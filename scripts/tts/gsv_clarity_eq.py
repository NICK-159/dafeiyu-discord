"""GPT-SoVITS 語音清晰度等化（EQ）後製。

以標準雙二階濾波器（RBJ Audio EQ Cookbook）處理單聲道浮點波形，支援多組可切換曲線：
- v1（預設，相容第一版）：85 Hz 高通、280 Hz -2.5 dB（Q 1.1）、3200 Hz +3.0 dB（Q 1.0）、7000 Hz high-shelf +1.5 dB
- claude（避開女聲基頻）：100 Hz 高通、450 Hz -2.0 dB（Q 1.0）、3000 Hz +2.0 dB（Q 0.9）、8000 Hz high-shelf +1.0 dB
- claude-noshelf：同 claude，但關閉高頻擱架（用於齒音與空氣感對照）
- natural（GPT 自然清新曲線）：85 Hz 高通、280 Hz -1.6 dB（Q 1.1）、3200 Hz +2.0 dB（Q 1.0）、7000 Hz high-shelf +0.6 dB
- natural-noshelf：同 natural，但關閉高頻擱架（用於齒音與空氣感對照）

strength 介於 0 與 1 之間；0 為原樣輸出，不進行任何濾波。
"""

from __future__ import annotations

import math
import numpy as np

EQ_PROFILES = ("v1", "claude", "claude-noshelf", "natural", "natural-noshelf")

# 每組曲線：(高通 Hz, 悶濁衰減 Hz/Q/dB, 咬字提升 Hz/Q/dB, 高頻擱架 Hz/Q/dB 或 None)
_PROFILE_SPECS: dict[str, tuple[float, tuple[float, float, float], tuple[float, float, float], tuple[float, float, float] | None]] = {
    "v1": (85.0, (280.0, 1.1, -2.5), (3200.0, 1.0, 3.0), (7000.0, 0.70710678, 1.5)),
    "claude": (100.0, (450.0, 1.0, -2.0), (3000.0, 0.9, 2.0), (8000.0, 0.70710678, 1.0)),
    "claude-noshelf": (100.0, (450.0, 1.0, -2.0), (3000.0, 0.9, 2.0), None),
    "natural": (85.0, (280.0, 1.1, -1.6), (3200.0, 1.0, 2.0), (7000.0, 0.70710678, 0.6)),
    "natural-noshelf": (85.0, (280.0, 1.1, -1.6), (3200.0, 1.0, 2.0), None),
}


def _highpass_biquad(freq: float, q: float, sample_rate: float) -> list[float]:
    w0 = 2.0 * math.pi * freq / sample_rate
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * q)
    b0 = (1.0 + cos_w0) * 0.5
    b1 = -(1.0 + cos_w0)
    b2 = (1.0 + cos_w0) * 0.5
    a0 = 1.0 + alpha
    a1 = -2.0 * cos_w0
    a2 = 1.0 - alpha
    return [b0 / a0, b1 / a0, b2 / a0, 1.0, a1 / a0, a2 / a0]


def _peaking_biquad(freq: float, q: float, gain_db: float, sample_rate: float) -> list[float]:
    a = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * freq / sample_rate
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * q)
    b0 = 1.0 + alpha * a
    b1 = -2.0 * cos_w0
    b2 = 1.0 - alpha * a
    a0 = 1.0 + alpha / a
    a1 = -2.0 * cos_w0
    a2 = 1.0 - alpha / a
    return [b0 / a0, b1 / a0, b2 / a0, 1.0, a1 / a0, a2 / a0]


def _highshelf_biquad(freq: float, q: float, gain_db: float, sample_rate: float) -> list[float]:
    a = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * freq / sample_rate
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * q)
    two_sqrt_a_alpha = 2.0 * math.sqrt(a) * alpha
    b0 = a * ((a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha)
    b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w0)
    b2 = a * ((a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha)
    a0 = (a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha
    a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cos_w0)
    a2 = (a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha
    return [b0 / a0, b1 / a0, b2 / a0, 1.0, a1 / a0, a2 / a0]


def build_clarity_sos(sample_rate: int, strength: float, profile: str = "v1") -> np.ndarray:
    """建立清晰度等化器的串接二階濾波係數矩陣（shape: [N, 6]）。"""
    spec = _PROFILE_SPECS.get(profile)
    if spec is None:
        raise ValueError(f"不支援的 EQ 曲線：{profile}（可用：{'、'.join(EQ_PROFILES)}）")
    hp_freq, mud_band, presence_band, shelf_band = spec

    sr = float(sample_rate)
    nyquist = sr * 0.5
    s = max(0.0, min(1.0, float(strength)))
    sections: list[list[float]] = []

    if nyquist > hp_freq * 1.4:
        sections.append(_highpass_biquad(hp_freq, 0.70710678, sr))
    if nyquist > mud_band[0] * 1.4:
        sections.append(_peaking_biquad(mud_band[0], mud_band[1], mud_band[2] * s, sr))
    if nyquist > presence_band[0] * 1.25:
        sections.append(_peaking_biquad(presence_band[0], presence_band[1], presence_band[2] * s, sr))
    if shelf_band is not None and nyquist > shelf_band[0] * 1.14:
        sections.append(_highshelf_biquad(shelf_band[0], shelf_band[1], shelf_band[2] * s, sr))

    return np.asarray(sections, dtype=np.float64)


def _apply_sos_pure(x: np.ndarray, sos: np.ndarray) -> np.ndarray:
    """無 scipy 時的純迴圈二階直式 II 轉置濾波後備實作。"""
    y = x.astype(np.float64, copy=True)
    for b0, b1, b2, _a0, a1, a2 in sos:
        z1 = 0.0
        z2 = 0.0
        for i in range(len(y)):
            xi = float(y[i])
            yi = b0 * xi + z1
            z1 = b1 * xi - a1 * yi + z2
            z2 = b2 * xi - a2 * yi
            y[i] = yi
    return y


def apply_clarity_eq(
    wav: np.ndarray,
    sample_rate: int,
    strength: float,
    profile: str = "v1",
) -> np.ndarray:
    """對單聲道浮點音訊套用語音清晰度 EQ；strength <= 0 時原樣回傳。"""
    s = max(0.0, min(1.0, float(strength)))
    if s <= 0.0 or wav.size == 0 or sample_rate <= 0:
        return wav

    sos = build_clarity_sos(sample_rate, s, profile)
    if sos.size == 0:
        return wav

    x = np.asarray(wav, dtype=np.float64)
    try:
        from scipy.signal import sosfilt

        filtered = sosfilt(sos, x)
    except Exception:
        filtered = _apply_sos_pure(x, sos)

    # 低強度時做平滑乾濕混音，讓 strength 趨近 0 時連續過渡（連同高通濾波一起平滑）
    if s < 0.25:
        wet = s / 0.25
        filtered = x * (1.0 - wet) + filtered * wet

    if not np.isfinite(filtered).all():
        return wav
    return filtered.astype(np.float32)
