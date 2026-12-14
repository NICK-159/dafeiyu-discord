"""從分離主唱核對合軌音高。每幀 10 ms，靜音為零。"""
import numpy as np
from scipy.fft import rfft
from scipy.ndimage import gaussian_filter1d, maximum_filter1d, uniform_filter1d


def _choir(lead, backing, parallel):
    """寬立體聲、不同八度長時間並行的合唱維持原安排。"""
    # 先轉成每 10 ms 的平均能量，避免長歌曲重複建立整首中間陣列。
    n = min(len(lead) // 441, len(parallel))
    if not n:
        return np.zeros(len(parallel), bool)

    def mean(x):
        return gaussian_filter1d(x[:n * 441].reshape(n, -1).mean(1), 5)

    left = mean(lead * lead)
    right = mean(backing * backing)
    corr = mean(lead * backing) / np.sqrt(left * right + 1.e-16)
    side = np.sqrt(mean((backing[:, 0] - backing[:, 1]) ** 2) / (right + 1.e-12)) * .5
    wide = (corr > .43) & (side > .41)
    density = uniform_filter1d(parallel[:n].astype(float), 145)
    choir = (uniform_filter1d(wide.astype(float), 145) > .5) & (density > .16)
    # 零星寬聲道回聲不等於整段合唱，避免將附近獨唱一併排除。
    choir &= uniform_filter1d(choir.astype(float), 145) > .55
    return np.pad(maximum_filter1d(choir, 681), (0, len(parallel) - n))


def _supported(audio, indices, higher, lower):
    """主唱頻譜須支持較高音，且不能只靠同時屬於低音的倍頻判斷。"""
    window = np.hanning(1280).astype("f")
    frames = np.lib.stride_tricks.sliding_window_view(np.pad(audio, 640), len(window))[::160]
    partial = np.arange(1, 8)
    keep = np.zeros(len(indices), bool)
    for start in range(0, len(indices), 256):
        rows = indices[start:start + 256]
        spec = np.abs(rfft(frames[rows] * window, n=2048))
        peaks = maximum_filter1d(spec, 5, axis=1)
        high = higher[rows, None] * partial
        low = lower[rows, None] * partial

        def strength(hz):
            bins = np.rint(hz * 2048 / 16000).astype(int)
            return np.take_along_axis(peaks, bins, axis=1) ** 2 / partial

        # 排除低音中同樣能由高音解釋的諧波，檢查是否仍有顯著低聲部。
        distinct = np.abs(low - np.rint(low / high[:, :1]) * high[:, :1]) > np.maximum(42, low * .03)
        hi = strength(high).sum(1)
        lo = (strength(low) * distinct).sum(1)
        keep[start:start + len(rows)] = (hi > .16 * spec.max(1) ** 2) & (hi > 3.2 * lo)
    return keep


def _upper_notes(mixed, primary, audio, allowed, corrected):
    """只在主唱漏檢或剛從上八度掉回合軌時，檢查延續中的高聲部。"""
    # 同時有多個偶次諧波、奇次諧波弱，才可能是合軌低估八度。
    missing = primary == 0
    same = np.abs(primary - mixed) < .065 * mixed
    rows = np.flatnonzero(allowed & (missing | same) & (mixed >= 110) & (mixed <= 390))
    window = np.hanning(1280).astype("f")
    frames = np.lib.stride_tricks.sliding_window_view(np.pad(audio, 640), 1280)[::160]
    support = np.zeros(len(mixed), bool)
    upper = np.zeros_like(mixed)
    for start in range(0, len(rows), 256):
        pos = rows[start:start + 256]
        spec = np.abs(rfft(frames[pos] * window, n=2048))
        peaks = maximum_filter1d(spec, 7, axis=1)
        bins = np.rint(mixed[pos, None] * np.arange(1, 9) * 2048 / 16000).astype(int)
        energy = np.take_along_axis(peaks, bins, axis=1) / (spec.max(1, keepdims=True) + 1.e-7)
        even = energy[:, 1::2]
        odd = energy[:, ::2]
        support[pos] = ((even.max(1) > .85) & ((even > .12).sum(1) >= 2)
                        & (np.sum(even ** 2, axis=1) > 6 * np.sum(odd ** 2, axis=1)))
        upper[pos] = mixed[pos] * 2

    active = (uniform_filter1d(support.astype(float), 13) > .54) & allowed & (upper > 0)
    for first, last in np.flatnonzero(np.diff(np.r_[False, active, False])).reshape(-1, 2):
        if last - first < 8:
            continue
        preceding = corrected[max(0, first - 8):first]
        if len(preceding) and not preceding[-1]:
            preceding = preceding[:0]
        follows = np.count_nonzero(np.abs(preceding - upper[first]) < .12 * upper[first]) >= 3
        if follows or (last - first >= 16 and np.all(missing[first:last])):
            # 音頭與尾音往往只有一條諧波。只在原有聲區內延續同一音，
            # 不跨過大跳或停頓，也不把別的樂句整體升八度。
            for step, start in [(-1, first), (1, last - 1)]:
                for delta in range(1, 13):
                    i = start + delta * step
                    if not 0 <= i < len(mixed) or not allowed[i] or mixed[i] <= 0:
                        break
                    if abs(mixed[i] / mixed[i - step] - 1) > .10 or mixed[i] > 405:
                        break
                    if corrected[i] == mixed[i]:
                        corrected[i] = 2 * mixed[i]
            corrected[first:last] = upper[first:last]


def _repair_dips(mixed, primary, corrected, allowed):
    """在已確認的撞音附近，處理轉音中短暫落到低聲部的幀。"""
    near = maximum_filter1d((corrected != mixed).astype("f"), 55) > 0
    voiced = corrected > 0
    jumps = np.abs(np.diff(np.log2(np.maximum(1, corrected)))) > 8 / 12
    edges = np.r_[0, np.flatnonzero(jumps) + 1, len(mixed)]
    for a, b in zip(edges, edges[1:]):
        if b - a > 10 or not near[a:b].any() or not allowed[a:b].all() or not voiced[a:b].all():
            continue
        left = corrected[a - 1] if a and voiced[a - 1] else 0
        right = corrected[b] if b < len(mixed) and voiced[b] else 0
        if not left or not right:
            if b - a > 4:
                continue
            left = right = max(left, right)
        if not left or max(left, right) > 1.4 * min(left, right):
            continue
        expected = np.linspace(left, right, b - a + 2)[1:-1]
        original = corrected[a:b]
        if (expected < 1.55 * original).any():
            continue
        ref = primary[a:b]
        # 主唱可靠則取實際轉音，否則僅允許整數倍頻落回兩側音域。
        multiple = np.clip(np.rint(expected / original), 2, 3)
        proposal = np.where(np.abs(ref / expected - 1) < .18, ref, original * multiple)
        if np.all(np.abs(proposal / expected - 1) < .22) and np.max(proposal) <= 820:
            corrected[a:b] = proposal


def guide_pitch(mixed, primary, audio, lead, backing):
    """回傳校正音高及可改用主唱內容的比例。audio 為 16 kHz 單聲道，兩分軌為 44.1 kHz。"""
    result = mixed.copy()
    blend = np.zeros(len(result), dtype="f")
    ratio = primary / np.maximum(mixed, .01)
    candidates = (mixed > 0) & (primary >= 110) & (primary <= 820) & (ratio > 2 ** (1.7 / 12))
    if not (mixed > 0).any():
        return result, blend
    power = np.mean(audio.reshape(len(result), 160) ** 2, axis=1)
    strong = gaussian_filter1d(power, 4) > max(1.e-10, np.percentile(power, 90) * .0007)
    choir = _choir(lead, backing, (ratio > 1.85) & (ratio < 2.15) & strong)
    indices = np.flatnonzero(candidates & strong & ~choir)
    confident = np.zeros(len(result), bool)
    confident[indices] = _supported(audio, indices, primary, mixed)
    # 110 ms 內至少四幀有頻譜支持才採用。
    selected = confident & (uniform_filter1d(confident.astype(float), 11, mode="constant") >= .32)
    result[selected] = primary[selected]

    _upper_notes(mixed, primary, audio, strong & ~choir, result)
    _repair_dips(mixed, primary, result, strong & ~choir)
    selected |= result != mixed
    # 持續撞音才改用主唱發音。短暫的錯音仍保留原合軌的子音與和聲。
    sustained = uniform_filter1d(selected.astype(float), 45, mode="constant") > .55
    if sustained.any():
        region = maximum_filter1d(sustained, 55) & strong & ~choir
        blend = gaussian_filter1d(region.astype("f"), 5)
        blend[choir] = 0
    return result, blend
