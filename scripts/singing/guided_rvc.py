"""常駐或單次 RVC C。使用與合軌模式相同的模型、活動遮罩與混音。"""
import json
from pathlib import Path
import sys

import giant_rvc as base
import numpy as np
import soundfile as sf
from scipy.signal import filtfilt
import torch

from lead_pitch import analyze_pitch
import duet_response as duet
from backing_split import detect_dual_conflict, follow_stereo_pan, runs as split_runs, smooth_backing_f0, soften_backing
from phrase_register import recover_short_dips
from voice_range import pitch_bins, plan_register


def _audio(path):
    # 與 RVC 的 vc_single 和 pipeline 使用相同的單聲道解碼、增益和高通。
    from infer.audio import load_audio
    from infer.vc.pipeline import bh, ah

    data = load_audio(str(path), 16000)
    data /= max(1., np.max(np.abs(data)) / .95)
    return filtfilt(bh, ah, data)


def _estimate_lead(model, audio):
    # 固定上限的分段，留 1.6 秒上下文。RMVPE 多回傳的尾幀不用於拼接。
    n = len(audio) // 160
    padded = np.pad(audio, 160 * 160, mode="reflect")
    result = np.zeros(n, dtype="f")
    for i in range(0, n, 1800):
        j = min(i + 1800, n)
        part = model.infer_from_audio(padded[i * 160:(j + 320) * 160], thred=.03)
        result[i:j] = part[160:160 + j - i]
    return result


def _guide(job, pipeline, model, check_duet=False):
    print("DFY:lead", flush=True)
    audio = np.pad(_audio(job / "vocals.wav"), pipeline.t_pad, mode="reflect")
    f0 = model.infer_from_audio(audio, thred=.03)
    pad = pipeline.t_pad // pipeline.window
    frames = len(audio) // pipeline.window
    n = len(f0) - 2 * pad
    if pipeline.window != 160 or not 0 <= len(f0) - frames <= 1:
        raise ValueError("unexpected RVC pitch grid")
    lead_audio = _audio(job / "lead.wav").astype("f")
    lead_audio = np.pad(lead_audio[:n * 160], (0, max(0, n * 160 - len(lead_audio))))
    primary = _estimate_lead(model, lead_audio)
    lead = sf.read(job / "lead.wav", dtype="float32")[0]
    backing = sf.read(job / "backing.wav", dtype="float32")[0]
    core = f0[pad:pad + n]
    corrected, blend, choir = analyze_pitch(core, primary, lead_audio, lead, backing)
    if check_duet:
        allowed = duet.candidates(core, primary, lead, backing, choir, corrected)
    core[:] = corrected
    if not np.isfinite(f0).all():
        raise ValueError("invalid guided pitch")
    path = job / "vocals.wav"
    if blend.any():
        # 只改換聲用的輸入。活動偵測和伴奏仍使用原分軌。
        path = job / "guided.wav"
        for i in range(0, len(lead), 441000):
            part = slice(i, min(i + 441000, len(lead)))
            weight = np.interp(np.arange(part.start, part.stop) / 441, np.arange(n), blend)
            lead[part] += backing[part] * (1 - weight[:, None])
        sf.write(path, lead, 44100, subtype="FLOAT")
    if check_duet and allowed.any():
        # 常駐與單次模式共用工作目錄。只保留這首歌的計畫，不跨任務保存模型狀態。
        np.savez(job / "duet-plan.npz", allowed=allowed, frames=frames, f0=f0,
                 primary=primary, choir=choir)
        return None
    core[:] = recover_short_dips(core, primary, choir)
    split_mask = detect_dual_conflict(primary, core, lead, backing, choir)
    if split_mask.any():
        # 雙聲部衝突段把和聲從主 RVC 輸入抽離，主 RVC 僅吃乾淨主唱與主唱音高。
        from scipy.ndimage import gaussian_filter1d

        w = gaussian_filter1d(split_mask.astype("f"), 3.0)
        core[:] = np.where(split_mask & (primary > 0), primary, core)
        src_audio = sf.read(path, dtype="float32", always_2d=True)[0]
        lead_raw = sf.read(job / "lead.wav", dtype="float32", always_2d=True)[0]
        for i in range(0, len(src_audio), 441000):
            part = slice(i, min(i + 441000, len(src_audio)))
            weight = np.interp(np.arange(part.start, part.stop) / 441, np.arange(n), w)
            src_audio[part] += weight[:, None] * (lead_raw[part] - src_audio[part])
        path = job / "split-lead.wav"
        sf.write(path, src_audio, 44100, subtype="FLOAT")
        np.save(job / "split-mask.npy", split_mask)
    return path, frames, f0


def _resume(job, pipeline, model):
    with np.load(job / "duet-plan.npz", allow_pickle=False) as plan:
        allowed, frames, f0 = plan["allowed"], int(plan["frames"]), plan["f0"]
        primary = plan["primary"] if "primary" in plan else None
        choir = plan["choir"] if "choir" in plan else None
    pad = pipeline.t_pad // pipeline.window
    n = len(allowed)
    if (pipeline.window != 160 or allowed.shape != (n,) or allowed.dtype != bool
            or len(f0) != n + 2 * pad or not 0 <= len(f0) - frames <= 1):
        raise ValueError("invalid second lead plan")
    current = f0[pad:pad + n]
    source = job / "duet-lead.wav"
    audio = _audio(source).astype("f")
    audio = np.pad(audio[:n * 160], (0, max(0, n * 160 - len(audio))))
    other = _estimate_lead(model, audio)
    pitch, choice = duet.select_voice(current, other, allowed)
    path = job / "guided.wav"
    if not path.exists():
        path = job / "vocals.wav"
    if choice.any():
        first, rate = sf.read(path, dtype="float32", always_2d=True)
        second, alt_rate = sf.read(source, dtype="float32", always_2d=True)
        if first.shape != second.shape or rate != 44100 or alt_rate != rate:
            raise ValueError("unaligned second lead")
        weight = duet.content_weight(first, second, current, other, choice)
        for start, stop in duet.runs(weight > 0):
            left, right = start * 441, min(len(first), stop * 441)
            w = np.interp(np.arange(left, right) / 441, np.arange(n), weight)
            first[left:right] += w[:, None] * (second[left:right] - first[left:right])
        path = job / "duet-input.wav"
        sf.write(path, first, rate, subtype="FLOAT")
    current[:] = recover_short_dips(pitch, primary, choir) if primary is not None else pitch
    if not np.isfinite(f0).all():
        raise ValueError("invalid second lead pitch")
    split_mask = np.zeros(n, dtype=bool)
    if primary is not None and (job / "lead.wav").is_file() and (job / "backing.wav").is_file():
        lead = sf.read(job / "lead.wav", dtype="float32")[0]
        backing = sf.read(job / "backing.wav", dtype="float32")[0]
        # 已被第二組主唱接管的段落不重複分軌
        split_mask = detect_dual_conflict(primary, current, lead, backing, choir) & ~(choice > 0)
        if split_mask.any():
            from scipy.ndimage import gaussian_filter1d

            w = gaussian_filter1d(split_mask.astype("f"), 3.0)
            current[:] = np.where(split_mask & (primary > 0), primary, current)
            src_audio = sf.read(path, dtype="float32", always_2d=True)[0]
            lead_raw = sf.read(job / "lead.wav", dtype="float32", always_2d=True)[0]
            for i in range(0, len(src_audio), 441000):
                part = slice(i, min(i + 441000, len(src_audio)))
                weight = np.interp(np.arange(part.start, part.stop) / 441, np.arange(n), w)
                src_audio[part] += weight[:, None] * (lead_raw[part] - src_audio[part])
            path = job / "split-lead.wav"
            sf.write(path, src_audio, 44100, subtype="FLOAT")
            np.save(job / "split-mask.npy", split_mask)
    return path, frames, f0


def _render_split_backing(cfg, job, vc, model, split_mask, raise_low):
    """僅針對雙聲部衝突區段將 backing.wav 獨立進 RVC、柔化並還原原左右聲道擺位。"""
    import soxr
    from scipy.ndimage import gaussian_filter1d

    total_frames = int((job / "frames").read_text())
    n48 = max(total_frames, base.RATE)
    backing, sr_in = sf.read(job / "backing.wav", dtype="float32", always_2d=True)
    extra = np.zeros((n48, 2), dtype="f")
    w_mask = gaussian_filter1d(split_mask.astype("f"), 3.0)

    for a, b in split_runs(split_mask):
        pad_f = 50  # 前後各留 0.5 秒上下文避免切邊
        sa = max(0, a - pad_f)
        sb = min(len(split_mask), b + pad_f)
        i0, i1 = sa * 441, min(len(backing), sb * 441)
        if i1 - i0 < 4410:
            continue
        seg = backing[i0:i1]
        seg_wav = job / f"split-back-{sa}.wav"
        sf.write(seg_wav, seg, sr_in, subtype="FLOAT")

        def back_pitch(audio, p_len, key, method):
            f0 = model.infer_from_audio(audio.copy(), thred=.03)
            if not np.isfinite(f0).all():
                raise ValueError("invalid backing pitch")
            pad = vc.pipeline.t_pad // vc.pipeline.window
            end = len(f0) - pad if pad else len(f0)
            core = smooth_backing_f0(f0[pad:end])
            planned, _ = plan_register(core, raise_low)
            core[:] = planned
            f0[pad:end] = core
            if pad:
                mirrored = np.pad(core, pad, mode="reflect")
                f0[:pad] = mirrored[:pad]
                f0[end:] = mirrored[end:]
            return pitch_bins(f0), f0

        orig_get_f0 = vc.pipeline.get_f0
        try:
            vc.pipeline.get_f0 = back_pitch
            _, (out_sr, samples) = vc.vc_single(0, str(seg_wav), 0, "rmvpe", cfg["rvcIndex"], 0.0, 3, 0.5, 0.5)
        finally:
            vc.pipeline.get_f0 = orig_get_f0
        if samples is None or len(samples) == 0:
            continue

        o0 = int(round(sa * base.RATE / 100))
        o1 = min(n48, int(round(sb * base.RATE / 100)))
        seg_n48 = o1 - o0
        if seg_n48 <= 0:
            continue
        y = soxr.resample(samples.astype("f") / 32768.0, out_sr, base.RATE)
        if len(y) < seg_n48:
            y = np.pad(y, (0, seg_n48 - len(y)))
        y = y[:seg_n48]
        ref48 = soxr.resample(seg, sr_in, base.RATE)
        if len(ref48) < seg_n48:
            ref48 = np.pad(ref48, ((0, seg_n48 - len(ref48)), (0, 0)))
        ref48 = ref48[:seg_n48]

        src_rms = base.rms(ref48.mean(1), 480)
        ref_std = max(1e-7, float(np.std(ref48.mean(1))))
        gate = gaussian_filter1d(np.clip((src_rms / (0.015 * ref_std) - 0.5) / 1.5, 0.0, 1.0), 1.5)
        y *= np.interp(np.arange(seg_n48) / 480.0, np.arange(len(gate)), gate).astype("f")
        y *= min(10.0, ref_std / max(1e-7, float(np.std(y))))
        y = soften_backing(y, base.RATE)
        stereo = follow_stereo_pan(y, ref48, base.RATE) * np.float32(0.62)

        env = np.interp(np.arange(o0, o1) / 480.0, np.arange(len(w_mask)), w_mask).astype("f")
        extra[o0:o1] += stereo * env[:, None]
    return extra


class GuidedVoice:
    """只替換本次 RVC 取音高的步驟，不將音高或來源留給下一首。"""

    def __init__(self, vc, path, frames, f0, raise_low):
        self.vc = vc
        self.path = str(path)
        self.frames = frames
        self.f0 = f0
        self.raise_low = raise_low

    def vc_single(self, speaker, input_path, *args):
        def pitch(audio, p_len, key, method):
            if p_len != self.frames:
                raise ValueError("unaligned RVC input")
            pad = self.vc.pipeline.t_pad // self.vc.pipeline.window
            f0 = self.f0.copy()
            base.raise_low_phrases(f0, pad, self.raise_low)
            # 校音只改了核心區，補邊一律依最後的音高重做。
            if pad:
                f0 = np.pad(f0[pad:len(f0) - pad], pad, mode="reflect")
            return pitch_bins(f0), f0

        original = self.vc.pipeline.get_f0
        try:
            self.vc.pipeline.get_f0 = pitch
            return self.vc.vc_single(speaker, self.path, *args)
        finally:
            self.vc.pipeline.get_f0 = original


def convert(cfg, job, vc, model, check_duet=False):
    split_file = job / "split-mask.npy"
    split_file.unlink(missing_ok=True)
    with torch.no_grad():
        if check_duet and (job / "duet-plan.npz").is_file():
            guide = _resume(job, vc.pipeline, model)
        else:
            guide = _guide(job, vc.pipeline, model, check_duet)
    if guide is None:
        return
    path, frames, f0 = guide
    raise_low = cfg.get("raiseLowPhrases", True)
    extra_backing = None
    if split_file.is_file():
        split_mask = np.load(split_file, allow_pickle=False)
        if split_mask.any():
            with torch.no_grad():
                extra_backing = _render_split_backing(cfg, job, vc, model, split_mask, raise_low)
    base.convert(cfg, job, GuidedVoice(vc, path, frames, f0, raise_low), model, extra_backing=extra_backing)


def main():
    check_duet = len(sys.argv) == 6 and sys.argv[3] == "--second-lead"
    if check_duet:
        _, stage, config_path, _, _, folder = sys.argv
    else:
        _, stage, config_path, folder = sys.argv
    if stage != "rvc":
        raise ValueError("expected RVC stage")
    torch.set_num_threads(4)
    cfg = json.loads(Path(config_path).read_text(encoding="utf-8-sig"))
    job = None if folder == "--resident" else Path(folder).resolve()
    vc, model = base.load_rvc(cfg)

    def infer(path):
        convert(cfg, path, vc, model, check_duet)

    if job is None:
        base.serve(infer)
    else:
        infer(job)


if __name__ == "__main__":
    main()
