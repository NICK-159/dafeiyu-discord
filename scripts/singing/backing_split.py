"""雙聲部疊唱衝突段落的分軌轉唱與和聲柔化輔助工具。

當主唱與和聲同時大聲疊唱且音高不同（例如男女對唱）時，將兩者混成單聲道送進 RVC
容易造成音高亂跳、啞音與破音。此模組負責：
1. 偵測持續的雙聲部衝突區段（一般獨唱歌不觸發，零額外耗時）。
2. 對和聲軌音高做輕量中值平滑，減少殘響造成的單幀毛刺。
3. 對轉唱後的和聲做 180 Hz–6.5 kHz 柔化濾波，並依原和聲左右聲道能量比例還原擺位。
"""

from __future__ import annotations

import numpy as np
from scipy.ndimage import gaussian_filter1d, maximum_filter1d, median_filter, minimum_filter1d, uniform_filter1d
from scipy.signal import butter, sosfilt


def runs(mask: np.ndarray) -> np.ndarray:
    return np.flatnonzero(np.diff(np.r_[False, mask, False])).reshape(-1, 2)


def _frame_rms_44k(stereo: np.ndarray, n: int) -> np.ndarray:
    mono = stereo.mean(axis=1) if stereo.ndim > 1 else stereo
    need = n * 441
    if len(mono) < need:
        mono = np.pad(mono, (0, need - len(mono)))
    else:
        mono = mono[:need]
    return np.sqrt(np.mean(mono.reshape(n, 441).astype(np.float64) ** 2, axis=1) + 1e-12)


def detect_dual_conflict(
    primary: np.ndarray,
    mixed: np.ndarray,
    lead: np.ndarray,
    backing: np.ndarray,
    choir: np.ndarray | None = None,
) -> np.ndarray:
    """偵測主唱與和聲同時疊唱且音高衝突的持續區段（每幀 10 ms）。"""
    n = min(len(primary), len(mixed))
    if n < 250:
        return np.zeros(len(mixed), dtype=bool)

    lead_e = gaussian_filter1d(_frame_rms_44k(lead, n), 3)
    back_e = gaussian_filter1d(_frame_rms_44k(backing, n), 3)
    voc_ref = float(np.percentile(lead_e + back_e, 90))
    if voc_ref < 1e-5:
        return np.zeros(len(mixed), dtype=bool)

    back_loud = (back_e > 0.08 * voc_ref) & (back_e > 0.45 * lead_e)
    both_voiced = (primary[:n] > 0) & (mixed[:n] > 0)
    semitone_diff = np.abs(12.0 * np.log2((primary[:n] + 0.01) / (mixed[:n] + 0.01)))
    pitch_clash = both_voiced & (semitone_diff > 2.5)
    # 主唱暫歇或極弱而和聲大聲接唱，且緊鄰衝突段時一併納進分軌視窗
    back_solo = (back_e > 1.8 * lead_e) & (back_e > 0.12 * voc_ref)

    conflict = back_loud & (pitch_clash | back_solo)
    if choir is not None and len(choir) >= n:
        conflict &= ~maximum_filter1d(choir[:n].astype(bool), 201)

    # 需有持續 1 秒以上的雙聲部衝突，避免零星和聲或短暫回聲觸發
    dense = (uniform_filter1d((back_loud & pitch_clash).astype(float), 101, mode="constant") > 0.14) & (
        uniform_filter1d(conflict.astype(float), 101, mode="constant") > 0.28
    )
    bridged = minimum_filter1d(maximum_filter1d(dense, 151), 151)

    mask = np.zeros(len(mixed), dtype=bool)
    for start, stop in runs(bridged):
        if stop - start >= 200:
            mask[max(0, start - 40) : min(len(mixed), stop + 40)] = True
    return mask


def smooth_backing_f0(f0: np.ndarray) -> np.ndarray:
    """僅在連續有聲區做 3 幀中值濾波，抑制和聲殘響造成的單幀音高毛刺。"""
    out = f0.copy()
    voiced = out > 0
    if not voiced.any():
        return out
    med = median_filter(out, size=3)
    keep = voiced & (med > 0)
    out[keep] = med[keep]
    return out


def soften_backing(mono: np.ndarray, rate: int = 48000) -> np.ndarray:
    """柔化和聲軌：180 Hz 高通去低頻悶濁，6.5 kHz 二階低通削去 RVC 高頻毛刺。"""
    if len(mono) == 0 or rate <= 14000:
        return mono.astype(np.float32, copy=False)
    nyq = rate * 0.5
    hp = butter(2, 180.0 / nyq, btype="highpass", output="sos")
    lp = butter(2, 6500.0 / nyq, btype="lowpass", output="sos")
    y = sosfilt(hp, mono.astype(np.float64))
    y = sosfilt(lp, y)
    if not np.isfinite(y).all():
        return mono.astype(np.float32, copy=False)
    return y.astype(np.float32)


def follow_stereo_pan(mono: np.ndarray, ref_stereo: np.ndarray, rate: int = 48000) -> np.ndarray:
    """依原和聲左右聲道能量比例分配單聲道輸出（無延遲、單聲道相容零梳狀濾波）。"""
    n = len(mono)
    if n == 0:
        return np.zeros((0, 2), dtype=np.float32)
    if ref_stereo.ndim < 2 or ref_stereo.shape[1] < 2:
        return np.repeat(mono[:, None].astype(np.float32), 2, axis=1)

    hop = max(1, rate // 50)  # 20 ms
    ref = ref_stereo[:n]
    if len(ref) < n:
        ref = np.pad(ref, ((0, n - len(ref)), (0, 0)))
    frames = n // hop
    if frames == 0:
        return np.repeat(mono[:, None].astype(np.float32), 2, axis=1)

    blk = ref[: frames * hop].reshape(frames, hop, 2).astype(np.float64)
    left_e = gaussian_filter1d(np.sqrt(np.mean(blk[:, :, 0] ** 2, axis=1) + 1e-12), 2.5)
    right_e = gaussian_filter1d(np.sqrt(np.mean(blk[:, :, 1] ** 2, axis=1) + 1e-12), 2.5)
    norm = np.sqrt(0.5 * (left_e**2 + right_e**2) + 1e-12)
    # 音量太微弱時退回居中（1.0 / 1.0），避免雜訊造成聲像亂飄
    quiet = norm < 1e-4
    g_left = np.where(quiet, 1.0, np.clip(left_e / norm, 0.35, 1.30))
    g_right = np.where(quiet, 1.0, np.clip(right_e / norm, 0.35, 1.30))

    grid = np.arange(frames, dtype=np.float64)
    pos = np.arange(n, dtype=np.float64) / float(hop)
    gl = np.interp(pos, grid, g_left).astype(np.float32)
    gr = np.interp(pos, grid, g_right).astype(np.float32)
    m = mono.astype(np.float32, copy=False)
    return np.stack([m * gl, m * gr], axis=1)
