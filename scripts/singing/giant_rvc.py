"""方案③合軌換聲。支援單次推論和 B 方案的兩個常駐程序。"""
import gc
import json
import os
from pathlib import Path
import random
import sys

os.environ.update(OMP_NUM_THREADS="4", OPENBLAS_NUM_THREADS="2", RVC_CUDA_GRAPH="0")
import numpy as np
import soundfile as sf
import torch

import voice_range
# 常駐程序啟動時就要載入全部轉唱模組：快取鍵用啟動當下的腳本指紋，延後匯入會載到之後才改的版本。
from mastering import master
from voice_range import pitch_bins, plan_register

RATE = 48000
# 最近一次換聲各分段補回的樣本數，供轉唱診斷檔讀取。
segment_short = []


class _TiledFeedForward(torch.nn.Sequential):
    """只分批計算彼此獨立的特徵列，不切時間或頻率注意力的上下文。"""

    def forward(self, x):
        # 雙段批次的中間層約 776 MiB。較小的批次沿用原始路徑。
        expanded = x.numel() // x.shape[-1] * self[1].out_features
        if self.training or expanded * x.element_size() <= 512 * 1024 ** 2:
            return super().forward(x)
        rows = x.reshape(-1, x.shape[-1])
        forward = super().forward
        return torch.cat([forward(part) for part in rows.chunk(4)]).view_as(x)


def _tile_feed_forward(net):
    # 僅處理已知的逐列前饋層，其他模型結構保留原實作及權重。
    nn = torch.nn
    for layer in list(net.modules()):
        if type(layer).__name__ != "FeedForward":
            continue
        seq = getattr(layer, "net", None)
        if (type(seq) is nn.Sequential and len(seq) == 6
                and type(seq[0]).__name__ == "RMSNorm"
                and tuple(type(op) for op in list(seq)[1:]) ==
                (nn.Linear, nn.GELU, nn.Dropout, nn.Linear, nn.Dropout)
                and seq[1].in_features == seq[4].out_features):
            layer.net = _TiledFeedForward(*seq).eval()


def load_giant(cfg):
    sys.path[:0] = cfg["giantImports"]
    import yaml
    from models.bs_roformer.bs_roformer import BSRoformer

    params = yaml.safe_load(Path(cfg["giantYaml"]).read_text(encoding="utf8").replace("!!python/tuple", ""))
    opts = params["model"]
    for key in ("freqs_per_bands", "multi_stft_resolutions_window_sizes"):
        opts[key] = tuple(opts[key])
    if opts["num_stems"] != 3:
        raise ValueError("expected Giant three-stem model")
    torch.backends.cuda.matmul.allow_tf32 = True
    net = BSRoformer(**opts)
    net.load_state_dict(torch.load(cfg["giantWeights"], weights_only=True, map_location="cpu"))
    _tile_feed_forward(net)
    net.eval().cuda()
    chunk = params["audio"]["chunk_size"]
    step = chunk // params["inference"]["num_overlap"]
    return net, chunk, step


def note_single(job):
    # 只供轉唱診斷檔讀取，寫不進去不影響分軌。
    try:
        (job / "single").touch()
    except OSError:
        pass


def separate(job, net, chunk, step, batch_size):
    from scipy.signal import resample_poly

    audio, sr = sf.read(job / "input.wav", dtype="float32", always_2d=True)
    if sr != RATE or audio.shape[1] != 2 or not len(audio):
        raise ValueError("unsupported audio")
    (job / "frames").write_text(str(len(audio)))
    # 短音檔補足分析窗的上下文，混音時依原始幀數裁回。
    if len(audio) < RATE:
        audio = np.pad(audio, ((0, RATE - len(audio)), (0, 0)))
    mix = resample_poly(audio, 147, 160)
    del audio
    pad = chunk - step
    n = len(mix)
    x = np.pad(mix.T, ((0, 0), (pad, chunk)), mode="reflect")
    del mix
    window = np.hanning(chunk).astype("f")
    out = np.zeros((3, 2, x.shape[1]), "f")
    weight = np.zeros(x.shape[1], "f")
    with torch.inference_mode():
        blocks = range(0, pad + n, step)
        done = 0
        while done < len(blocks):
            if not job.exists():
                raise InterruptedError()
            starts = blocks[done:done + batch_size]
            inputs = np.stack([x[:, start:start + chunk] for start in starts])
            try:
                result = net(torch.from_numpy(inputs).cuda()).float().cpu().numpy()
            except torch.cuda.OutOfMemoryError:
                if len(starts) == 1:
                    raise
                batch_size = 1
                print("DFY:single", flush=True)
                note_single(job)
                result = None
            if result is None:
                torch.cuda.empty_cache()
                continue
            for start, stems in zip(starts, result, strict=True):
                block = slice(start, start + chunk)
                out[:, :, block] += stems * window
                weight[block] += window
            done += len(starts)
            print(f"DFY:split:{done}:{len(blocks)}", flush=True)
    out = out[:, :, pad:pad + n]
    out /= weight[pad:pad + n]
    for name, stem in zip(("lead", "backing", "music"), out):
        if not np.isfinite(stem).all():
            raise ValueError("invalid stem")
        sf.write(job / (name + ".wav"), stem.T, 44100, subtype="FLOAT")
    sf.write(job / "vocals.wav", (out[0] + out[1]).T, 44100, subtype="FLOAT")


def rms(audio, size):
    # 最後不足 10 ms 也要保留，讓各取樣率有相同幀數。
    if len(audio) % size:
        audio = np.pad(audio, ((0, -len(audio) % size), (0, 0)))
    return np.sqrt(np.mean(audio.reshape(len(audio) // size, -1) ** 2, axis=1) + 1e-12)


def activity(model, vocals, music):
    import soxr
    from scipy.ndimage import binary_closing, gaussian_filter1d, maximum_filter1d, uniform_filter1d

    v = 20 * np.log10(1e-8 + rms(vocals, 441))
    b = 20 * np.log10(1e-8 + rms(music, 441))
    audio = soxr.resample(vocals.mean(1), 44100, 16000)
    confidence = []
    for k in range(0, len(v), 2000):
        start = max(0, k - 50)
        part = audio[start * 160:(k + 2050) * 160]
        h = model.mel2hidden(model.extract_mel(part)).squeeze(0).amax(-1).float().cpu().numpy()
        confidence.append(h[k - start:k - start + min(2000, len(v) - k)])
    high = np.percentile(v, 90)
    pitched = (np.concatenate(confidence) > .13) & (v > high - 22) & (v > b - 15)
    primary = (v > high - 16) & (v > b - 11)
    core = (uniform_filter1d(pitched.astype(float), 21) > .48) | (uniform_filter1d(primary.astype(float), 26) > .68)
    core |= (v > high - 9) & (v > b - 9)
    core |= binary_closing(core, np.ones(125))
    return gaussian_filter1d(maximum_filter1d(core.astype(float), 81, origin=6), 5)


def raise_low_phrases(f0, pad_frames, enabled=True):
    """依聲線音域以整八度調整樂句，保留原有轉音與無聲幀。停用時只留下音域摘要。"""
    end = len(f0) - pad_frames if pad_frames else len(f0)
    core = f0[pad_frames:end]
    planned, _ = plan_register(core, enabled)
    if np.array_equal(planned, core):
        return
    core[:] = planned
    # RVC 在頭尾加上鏡射音訊，保持邊界的音高與實際樂句一致。
    if pad_frames:
        mirrored = np.pad(core, pad_frames, mode="reflect")
        f0[:pad_frames] = mirrored[:pad_frames]
        f0[end:] = mirrored[end:]
    print("DFY:octave", flush=True)


def align_segments(pipeline):
    """讓每個分段的輸出長度等於音高幀數，分段切點才不會提前。"""
    inner = pipeline.vc
    hop = pipeline.t_pad_tgt // pipeline.x_pad // 100

    def aligned(model, net_g, sid, audio0, pitch, pitchf, *rest):
        out = inner(model, net_g, sid, audio0, pitch, pitchf, *rest)
        if not np.isfinite(out).all():
            raise ValueError("invalid RVC output")
        # HuBERT 每段少回 1～2 幀，原流程從尾端裁掉上下文時會連真實音訊一起裁掉。
        # 補的零落在隨後被裁掉的尾端上下文內。
        short = max(0, pitch.shape[1] * hop - len(out))
        segment_short.append(short)
        return np.pad(out, (0, short))

    pipeline.vc = aligned


def load_rvc(cfg):
    repo = Path(cfg["rvcRoot"])
    os.chdir(repo)
    sys.path.insert(0, str(repo))
    sys.argv = ["infer"]
    os.environ.update(weight_root=str(repo / "assets/weights"), index_root=str(repo / "logs"),
                      outside_index_root=str(repo / "assets/indices"), rmvpe_root=str(repo / "assets/rmvpe"))
    from configs.config import Config
    from infer.vc.modules import VC, load_hubert
    from infer.rmvpe import RMVPE

    vc = VC(Config())
    vc.get_vc("dfyUV100.pth")
    vc.hubert_model = load_hubert(vc.config)
    model = RMVPE(str(repo / "assets/rmvpe/rmvpe.pt"), is_half=vc.pipeline.is_half, device=vc.pipeline.device)

    def unvoiced_f0(x, p_len, f0_up_key, f0_method):
        # C 訓練時無聲區的連續 F0 為零，不跨空白補音高。粗音高仍依 RVC 的 50–1100 Hz 編碼。
        f0 = model.infer_from_audio(x, thred=.03)
        # 與主唱校音路徑一致：補邊在內，音高有 NaN 或無限大就讓這首失敗。
        if not np.isfinite(f0).all():
            raise ValueError("invalid pitch")
        raise_low_phrases(f0, vc.pipeline.t_pad // vc.pipeline.window, cfg.get("raiseLowPhrases", True))
        return pitch_bins(f0), f0

    vc.pipeline.get_f0 = unvoiced_f0
    align_segments(vc.pipeline)
    return vc, model


def convert(cfg, job, vc, model, extra_backing=None):
    from concurrent.futures import ThreadPoolExecutor

    import soxr
    from scipy.ndimage import gaussian_filter1d

    frames = int((job / "frames").read_text())
    n = max(frames, RATE)

    def fit(x, rate=44100):
        y = soxr.resample(x, rate, RATE)
        if len(y) < n:
            y = np.pad(y, [(0, n - len(y))] + [(0, 0)] * (y.ndim - 1))
        return y[:n]

    def stem(name):
        return sf.read(job / (name + ".wav"), dtype="float32")[0]

    def mix_gain(source, gate):
        # 這些量只取自原分軌。逐軌讀取，背景工作只回傳每 10 ms 的增益與參考音量。
        lead = rms(fit(stem("lead")), 480)
        backing = rms(fit(stem("backing")), 480)
        rel = 20 * np.log10((backing + 1e-7) / (np.percentile(lead, 90) + 1e-7))
        support = gaussian_filter1d(np.clip((rel + 31) / 10, 0, 1), 3)
        source = fit(source)
        ref = max(1e-7, np.std(source.mean(1)))
        mask = gaussian_filter1d(np.clip((rms(source, 480) / (.012 * ref) - .5) / 1.5, 0, 1), 1.5)
        return ref, np.maximum(gate[:len(support)], support) * mask

    vocals, music = stem("vocals"), stem("music")
    with ThreadPoolExecutor(max_workers=1) as cpu, torch.no_grad():
        print("DFY:activity", flush=True)
        gate = activity(model, vocals, music)
        # 人聲活動偵測已完成，先歸還閒置的暫存區，避免與換聲峰值疊加。
        # 常駐的模型、權重和仍在使用的張量不受影響。
        if torch.cuda.is_initialized():
            torch.cuda.empty_cache()
        torch.manual_seed(42)
        np.random.seed(42)
        random.seed(42)
        print("DFY:convert", flush=True)
        levels = cpu.submit(mix_gain, vocals, gate)
        del vocals
        segment_short.clear()
        voice_range.last_info = None  # 診斷檔不可沿用上一首的音域摘要
        _, (sr, samples) = vc.vc_single(0, str(job / "vocals.wav"), 0, "rmvpe", cfg["rvcIndex"], .12, 0, .25, .33)
        # 分段補齊後，輸出只會比來源短不足一幀的尾端。
        if samples is None or abs(len(samples) / sr - n / RATE) > .02:
            raise ValueError("RVC conversion failed")
        print("DFY:mix", flush=True)
        ref, gain = levels.result()
    y = samples.astype("f") / 32768
    rvc_peak = float(np.abs(y).max())
    y = fit(y, sr)
    # 保護側聲道和聲。合成後只混入 Giant 伴奏，避免原唱疊回。
    # 以全曲樣本位置分段插值，避免同時建立多份整首長度的 double 陣列。
    positions = np.arange(len(gain))
    for start in range(0, n, RATE * 10):
        stop = min(start + RATE * 10, n)
        y[start:stop] *= np.interp(np.arange(start, stop) / 480, positions, gain).astype("f")
    vocal_scale = min(10., ref / max(1e-7, np.std(y)))
    y *= vocal_scale
    # 伴奏加入前只留下 20 Hz 人聲強度，讓舞台在間奏時閉嘴。
    levels = rms(y[:frames, None], RATE // 20)
    if extra_backing is not None:
        mix = (fit(music) * .75 + .85 * (y[:, None] + extra_backing[:n]))[:frames]
    else:
        mix = (fit(music) * .75 + .85 * y[:, None])[:frames]
    # 母帶還要配置整首長度的增益曲線，先放掉用不到的分軌與人聲。
    del music, samples, y
    fade_frames = min(1200, frames // 2)
    if fade_frames > 1:
        fade = np.linspace(0, 1, fade_frames, dtype="f")[:, None]
        mix[:fade_frames] *= fade
        mix[-fade_frames:] *= fade[::-1]
    peak = np.abs(mix).max()
    if not np.isfinite(peak) or peak < .001:
        raise ValueError("invalid mix")
    # 母帶只乘增益：整首共用的靜態增益調到目標響度，limiter 再壓住短暫的峰值。
    target = cfg.get("targetLufs", -15)
    mix, mastered = master(mix, RATE, target, inplace=True)
    try:
        # limiter 的衰減只在峰值附近幾十毫秒，嘴型強度只跟靜態增益。
        (levels * (.85 * 10 ** (mastered["gain_db"] / 20))).astype("<f4").tofile(job / "vocal.rms")
    except OSError:
        pass  # 嘴型資料為選用，寫入失敗仍能播放混音。
    try:
        # 供日後掃全庫找超低音、高音越界或響度異常的歌。
        report = dict(seconds=round(frames / RATE, 3), register=voice_range.last_info,
                      segment_padding=list(segment_short), rvc_peak=round(rvc_peak, 4),
                      vocal_scale=round(float(vocal_scale), 4), single_batch=(job / "single").exists(),
                      mastering=dict(target_lufs=target, **mastered))
        (job / "render.json").write_text(json.dumps(report, allow_nan=False), encoding="utf8")
    except (OSError, TypeError, ValueError):
        pass  # 診斷檔為選用。
    sf.write(job / "mix.wav", mix, RATE, subtype="PCM_16")


def serve(infer):
    from queue import Queue
    from threading import Thread

    # 即使 Windows venv 啟動器先退出，父程序關閉管線也必須釋放 GPU。
    requests = Queue()

    def receive():
        try:
            for line in sys.stdin:
                requests.put(json.loads(line))
        finally:
            os._exit(0)

    Thread(target=receive, daemon=True).start()
    print("DFY:ready", flush=True)
    while True:
        job = Path(requests.get())
        if not job.is_absolute() or not job.name.startswith("render-"):
            raise ValueError("invalid job")
        infer(job)
        gc.collect()
        torch.cuda.empty_cache()
        print("DFY:done", flush=True)


def main():
    stage, config_path, folder = sys.argv[1:]
    torch.set_num_threads(4)
    settings = json.loads(Path(config_path).read_text(encoding="utf-8-sig"))
    resident = folder == "--resident"
    job = None if resident else Path(folder).resolve()
    if stage == "giant":
        context = load_giant(settings)
        def infer(path):
            separate(path, *context, batch_size=2 if resident else 1)
    elif stage == "rvc":
        context = load_rvc(settings)
        def infer(path):
            convert(settings, path, *context)
    else:
        raise ValueError("invalid stage")
    if resident:
        serve(infer)
    else:
        infer(job)


if __name__ == "__main__":
    main()
