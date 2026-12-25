"""成品混音的母帶：先把整合響度調到目標，再限制 true peak。

整首只乘增益（左右聲道共用同一條曲線），不濾波也不延遲，所以調性、人聲伴奏比
和逐樣本同步都不變。只用 numpy 與 scipy，可在 CPU 上單獨測試。
"""
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from scipy import signal
from scipy.ndimage import maximum_filter1d, uniform_filter1d

# 分段處理：整首的 double 或四倍超取樣陣列會是混音本身的數倍大。
CHUNK = 1 << 16
# 超取樣濾波器前後各看 10 個樣本；段邊界多取一些，結果才與整首一次算相同。
CONTEXT = 64
# 峰值兩側這麼多樣本內的增益都不高於峰值所需，樣本之間的波形才不會因增益變動而越界。
GUARD = 12
# 實測增益平滑後的殘餘越界只有 1e-5 dB（float32 捨入等級），多壓這個量就落在上限之內。
MARGIN_DB = .001
# 低於此值的衰減（不到 PCM16 的半個量化階）視為沒有，未受影響的段落因此逐位元不變。
FLOOR_DB = 1e-4
# 超取樣佔大部分時間且會釋放 GIL；只開兩條，不與播放中的程序搶 CPU。
WORKERS = 2


def _frames(x):
    return x[:, None] if x.ndim == 1 else x


def _k_weighting(rate):
    """BS.1770 的 K 加權（高頻擱架加高通）。規範只列 48 kHz 的係數，其他取樣率由同一組類比原型換算。"""
    def poles(freq, q):
        k = np.tan(np.pi * freq / rate)
        a0 = 1 + k / q + k * k
        return k, a0, [1, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0]

    high = 10 ** (3.999843853973347 / 20)
    band = high ** .4996667741545416
    q = .7071752369554196
    k, a0, a = poles(1681.974450955533, q)
    shelf = [(high + band * k / q + k * k) / a0, 2 * (k * k - high) / a0, (high - band * k / q + k * k) / a0]
    return np.array([shelf + a, [1, -2, 1] + poles(38.13547087602444, .5003270373238773)[2]])


def integrated_lufs(x, rate):
    """BS.1770-4 整合響度（LUFS）。x 為 (n,) 或 (n, 2)。不足一個 400 ms 區塊或全被閘門濾掉時回傳 -inf。"""
    x = _frames(np.asarray(x))
    hop = round(rate / 10)
    usable = len(x) // hop * hop  # 規範捨去尾端不完整的區塊
    sos = _k_weighting(rate)
    state = np.zeros((2, 2, x.shape[1]))
    energy = []
    for start in range(0, usable, hop * 100):
        # 高通的極點貼近單位圓，必須用 double 計算；逐段帶著濾波器狀態，不建立整首的 double。
        part, state = signal.sosfilt(sos, x[start:min(start + hop * 100, usable)], axis=0, zi=state)
        energy.append(np.square(part, out=part).reshape(-1, hop, x.shape[1]).sum(axis=(1, 2)))
    energy = np.concatenate(energy) if energy else np.zeros(0)
    if len(energy) < 4:
        return float("-inf")
    # 400 ms 區塊、75% 重疊，等於相鄰四個 100 ms 的能量和。
    power = (energy[:-3] + energy[1:-2] + energy[2:-1] + energy[3:]) / (4 * hop)
    keep = power > 10 ** ((-70 + .691) / 10)  # 絕對閘門 −70 LUFS
    if not keep.any():
        return float("-inf")
    keep &= power > power[keep].mean() / 10  # 相對閘門：比通過絕對閘門的平均低 10 LU
    return float(-.691 + 10 * np.log10(power[keep].mean()))


def _true_peak(x, start):
    """[start, start + CHUNK) 每個樣本位置的四倍超取樣峰值，左右聲道取大。

    四倍取樣點之間仍有更高的波形，預設濾波器在 15 kHz 以上也開始下垂，所以高頻會低估：
    對 16 倍、長濾波器的估計，15 kHz 正弦少 0.2 dB、19 kHz 少 0.35 dB，削波的白雜訊少 1.6 dB。
    實測的成品差不到 0.02 dB，上限留的 1.5 dB 足以涵蓋。每側 32 個樣本的濾波器要多花七成時間，
    高頻正弦仍少 0.15 dB，所以沒有換。
    """
    low = max(0, start - CONTEXT)
    part = x[low:start + CHUNK + CONTEXT]
    # 四個相位中有一個就是樣本本身，所以結果不會低於樣本峰值。
    peak = np.abs(signal.resample_poly(part, 4, 1, axis=0)).max(axis=1).reshape(-1, 4).max(axis=1)
    return peak[start - low:start - low + CHUNK]


def _release(reduction, samples):
    """就地讓衰減量在峰值後以時間常數指數回復。

    等同逐樣本的 r[i] = max(reduction[i], r[i-1] * k)。取對數後回復是一條斜線，
    加回斜線就能用累積最大值一次算完，不需要逐樣本迴圈。
    """
    decay = 1 / samples
    carry = -np.inf
    for start in range(0, len(reduction), CHUNK):
        part = reduction[start:start + CHUNK]
        if carry < np.log(FLOOR_DB) and not part.any():
            carry = -np.inf  # 大部分段落沒有峰值，直接略過
            continue
        ramp = decay * np.arange(len(part))
        with np.errstate(divide="ignore"):
            level = np.log(part, dtype="d")
        level += ramp
        np.maximum.accumulate(level, out=level)
        np.maximum(level, carry, out=level)
        carry = level[-1] - decay * len(part)  # 換成下一段的座標
        level -= ramp
        part[:] = np.exp(level, out=level)


def _limit(y, rate, ceiling_db, lookahead_ms, release_ms):
    """就地限制 y (n, 聲道) 的 true peak。回傳（最大衰減 dB、輸出的 true peak 線性值、衰減超過 3 dB 的時間比例）。"""
    n = len(y)
    if not n:
        return 0., 0., 0.
    ceiling = 10 ** (ceiling_db / 20)
    starts = range(0, n, CHUNK)
    reduction = np.empty(n, "f")
    with ThreadPoolExecutor(WORKERS) as pool:
        for start, peak in zip(starts, pool.map(lambda start: _true_peak(y, start), starts)):
            reduction[start:start + CHUNK] = peak
        peaks = [float(reduction[start:start + CHUNK].max()) for start in starts]
        if max(peaks) <= ceiling:
            return 0., max(peaks), 0.
        # 每個樣本位置需要的衰減量（dB）。沒超過上限的位置不需要衰減。
        target = ceiling * 10 ** (-MARGIN_DB / 20)
        reduction[reduction <= ceiling] = target
        reduction /= target
        np.log10(reduction, out=reduction)
        reduction *= 20
        # 前視：衰減量先向兩側延伸，再平滑成緩坡。平滑窗內每一點都已含峰值所需的量，
        # 所以平滑後峰值處的衰減不會不足；增益在峰值前 lookahead_ms 開始下降。
        width = max(0, (round(rate * lookahead_ms / 1000) - GUARD) // 4)
        held = maximum_filter1d(reduction, 2 * (2 * width + GUARD) + 1, mode="nearest")
        if release_ms > 0:
            _release(held, rate * release_ms / 1000)
        if width:
            uniform_filter1d(held, 2 * width + 1, output=reduction, mode="nearest")
            uniform_filter1d(reduction, 2 * width + 1, output=held, mode="nearest")
        reduction = held
        reduction[reduction < FLOOR_DB] = 0
        most = float(reduction.max())
        heavy = np.count_nonzero(reduction > 3) / n
        for start in starts:
            part = reduction[start:start + CHUNK]
            if part.any():
                y[start:start + CHUNK] *= np.power(10, part * np.float32(-.05))[:, None]

        def output_peak(item):
            index, start = item
            # 增益沒動過的段落，輸出的 true peak 就是輸入的，不必重算。
            if not reduction[max(0, start - CONTEXT):start + CHUNK + CONTEXT].any():
                return peaks[index]
            return float(_true_peak(y, start).max())

        peak = max(pool.map(output_peak, enumerate(starts)))
    if peak > ceiling:
        # 最後防線：萬一仍越界，整體補一個極小的靜態增益，保證輸出不超過上限。
        trim = ceiling / peak * (1 - 1e-6)
        y *= np.float32(trim)
        most -= 20 * np.log10(trim)
        peak *= trim
    return float(most), float(peak), heavy


def limit_true_peak(x, rate, ceiling_db=-1.5, lookahead_ms=5, release_ms=80):
    """前視式 true-peak limiter。回傳（y、最大衰減 dB）。

    y 與 x 同形狀且逐樣本對齊：前視是讓增益提早下降，不是延遲音訊。
    以四倍超取樣偵測樣本之間的峰值；左右聲道共用增益，聲像不會偏移。
    release_ms 是衰減量回復的時間常數。
    """
    y = np.array(x, dtype="f")
    most, _, _ = _limit(_frames(y), rate, ceiling_db, lookahead_ms, release_ms)
    return y, most


def master(mix, rate, target_lufs=-15.0, max_gain_db=12.0, inplace=False):
    """先調到目標響度，再過 limiter。回傳（out、info）；out 為 float32。

    預設不改動 mix。inplace 為真時直接改寫 mix（須為 float32）並回傳它，省下一份整首長度的混音。
    順序不能反：先限幅再拉響度會真的削波。info 的 gain_db 是整首共用的靜態增益，
    嘴型用的人聲強度要乘同一個值。響度量不到（太短或靜音）時增益為 0 dB、
    input_lufs 與 output_lufs 為 None；輸出全零時 true_peak_db 為 None，info 因此可直接寫成 JSON。

    目標太高時 limiter 得長時間壓住峰值，成品達不到目標，聽起來也會糊。
    output_lufs 與 limited_over_3db（衰減超過 3 dB 的時間比例）用來找出這種歌。
    """
    mix = np.asarray(mix)
    if inplace and mix.dtype != np.float32:
        raise TypeError("in-place mastering needs float32")
    loudness = integrated_lufs(mix, rate)
    measured = np.isfinite(loudness)
    gain_db = float(np.clip(target_lufs - loudness, -max_gain_db, max_gain_db)) if measured else 0.
    out = np.multiply(mix, 10 ** (gain_db / 20), out=mix if inplace else None, dtype="f")
    # 沿用 limiter 的預設值。
    reduction, peak, heavy = _limit(_frames(out), rate, *limit_true_peak.__defaults__)
    # limiter 沒動作時成品只差靜態增益，不必再量一次。
    result = integrated_lufs(out, rate) if reduction else loudness + gain_db
    return out, dict(
        input_lufs=loudness if measured else None,
        gain_db=gain_db,
        limiter_max_reduction_db=reduction,
        limited_over_3db=round(float(heavy), 6),
        output_lufs=float(result) if np.isfinite(result) else None,
        true_peak_db=float(20 * np.log10(peak)) if peak > 0 else None,
    )
