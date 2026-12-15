"""Giant 先做三軌分離，只有出現第二次請求時才載入額外的主唱分離器。"""
import json
from pathlib import Path
import sys

import numpy as np
import soundfile as sf
import torch

import giant_rvc as base
from duet_response import runs


def _load(settings, directory):
    import yaml
    sys.path[:0] = [p for p in settings["giantImports"] if p not in sys.path]
    from models.bs_roformer.bs_roformer import BSRoformer

    raw = (directory / "A.yaml").read_text(encoding="utf-8-sig")
    params = yaml.safe_load(raw.replace("!!python/tuple", ""))
    options = params["model"]
    for key in ("freqs_per_bands", "multi_stft_resolutions_window_sizes"):
        if key in options:
            options[key] = tuple(options[key])
    chunk = params["audio"]["chunk_size"]
    if (options.get("num_stems", 1) != 1 or chunk != 640000
            or params["audio"].get("sample_rate", 44100) != 44100):
        raise ValueError("incompatible second lead model")
    net = BSRoformer(**options)
    net.load_state_dict(torch.load(directory / "A.ckpt", map_location="cpu", weights_only=True))
    return net.eval().cuda(), chunk


def windows(allowed, samples, chunk):
    """沿用全曲網格，包含所有覆蓋候選區與 RMVPE 上下文的重疊窗。"""
    hop = chunk // 4
    selected = set()
    for start, stop in runs(allowed):
        left = max(0, (start - 165) * 441)
        right = min(samples, (stop + 165) * 441)
        selected.update(range(left // hop, (right + hop - 1) // hop + 3))
    return sorted(selected)


def _separate(job, net, chunk, allowed):
    audio, rate = sf.read(job / "vocals.wav", dtype="float32", always_2d=True)
    n = len(audio)
    if rate != 44100 or audio.shape[1] != 2 or abs(n - 441 * len(allowed)) > 882:
        raise ValueError("unaligned vocals")
    hop = chunk // 4
    pad = chunk - hop
    blocks = windows(allowed, n, chunk)
    x = np.pad(audio.T, ((0, 0), (pad, chunk)), mode="reflect")
    del audio
    out = np.zeros_like(x)
    weight = np.zeros(x.shape[-1], dtype="f")
    window = np.hanning(chunk).astype("f")
    for done, block in enumerate(blocks, 1):
        if not job.is_dir():
            raise InterruptedError()
        span = slice(block * hop, block * hop + chunk)
        part = torch.from_numpy(x[:, span].copy()).cuda()
        y = net(part[None])[0].float().cpu().numpy().reshape(2, -1)
        if y.shape[1] != chunk or not np.isfinite(y).all():
            raise ValueError("invalid second lead")
        out[:, span] += y * window
        weight[span] += window
        print(f"DFY:refine:{done}:{len(blocks)}", flush=True)
    # 未計算的外圍不可把只有一點點窗權重的殘音放大。
    weight = weight[pad:pad + n]
    result = (out[:, pad:pad + n] / np.maximum(weight, 1.e-5)).T
    result[weight < .05] = 0
    sf.write(job / "duet-lead.wav", result, 44100, subtype="FLOAT")


@torch.inference_mode()
def refine(job, settings, directory):
    print("DFY:refine", flush=True)
    with np.load(job / "duet-plan.npz", allow_pickle=False) as plan:
        allowed = plan["allowed"]
    if allowed.ndim != 1 or allowed.dtype != bool or not allowed.any():
        raise ValueError("invalid second lead plan")
    # 第一段 Giant 使用 TF32，第二段以原始 FP32 分離，結束後還原常駐設定。
    previous = torch.backends.cuda.matmul.allow_tf32
    try:
        torch.backends.cuda.matmul.allow_tf32 = False
        net, chunk = _load(settings, directory)
        _separate(job, net, chunk, allowed)
    finally:
        torch.backends.cuda.matmul.allow_tf32 = previous


def main():
    _, stage, config, flag, directory, folder = sys.argv
    if stage != "giant" or flag != "--second-lead" or not Path(directory).is_absolute():
        raise ValueError("expected Giant and second lead directory")
    torch.set_num_threads(4)
    settings = json.loads(Path(config).read_text(encoding="utf-8-sig"))
    resident = folder == "--resident"
    job = None if resident else Path(folder).resolve()
    if job is not None and (job / "duet-plan.npz").is_file():
        refine(job, settings, Path(directory))
        return
    context = base.load_giant(settings)

    def infer(path):
        if (path / "duet-plan.npz").is_file():
            refine(path, settings, Path(directory))
        else:
            base.separate(path, *context, batch_size=2 if resident else 1)

    if resident:
        base.serve(infer)
    else:
        infer(job)


if __name__ == "__main__":
    main()
