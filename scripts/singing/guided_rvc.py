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
from phrase_register import extend_low_phrases, recover_short_dips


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
    return path, frames, f0


def _pitch_bins(f0):
    lo, hi = 1127 * np.log(1 + np.array([50, 1100]) / 700)
    mel = 1127 * np.log(1 + f0 / 700)
    return np.rint(np.clip(1 + (mel - lo) * 254 / (hi - lo), 1, 255)).astype(np.int32)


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
            section = slice(pad, len(f0) - pad)
            if self.raise_low:
                base.raise_low_phrases(f0, pad)
                f0[section] = extend_low_phrases(self.f0[section], f0[section])
            if pad:
                f0 = np.pad(f0[section], pad, mode="reflect")
            return _pitch_bins(f0), f0

        original = self.vc.pipeline.get_f0
        try:
            self.vc.pipeline.get_f0 = pitch
            return self.vc.vc_single(speaker, self.path, *args)
        finally:
            self.vc.pipeline.get_f0 = original


def convert(cfg, job, vc, model, check_duet=False):
    with torch.no_grad():
        if check_duet and (job / "duet-plan.npz").is_file():
            guide = _resume(job, vc.pipeline, model)
        else:
            guide = _guide(job, vc.pipeline, model, check_duet)
    if guide is None:
        return
    base.convert(cfg, job, GuidedVoice(vc, *guide, cfg.get("raiseLowPhrases", True)), model)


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
