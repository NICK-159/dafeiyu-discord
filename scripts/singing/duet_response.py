"""辨認有持續聲部衝突的樂句，再以第二組主唱核對音高與發音。每幀 10 ms。"""
import numpy as np
from scipy.ndimage import (gaussian_filter1d, maximum_filter1d, minimum_filter1d,
                           uniform_filter1d, median_filter)


def runs(mask):
    return np.flatnonzero(np.diff(np.r_[False, mask, False])).reshape(-1, 2)


def average(mask, n=501):
    return uniform_filter1d(mask.astype(float), n, mode="constant")


def semitones(x, y):
    return 12 * np.log2((x + .01) / (y + .01))


def join(mask, gap):
    return minimum_filter1d(maximum_filter1d(mask, gap + 1), gap + 1)


def frames(wave, length):
    wav = wave[:length * 441]
    return np.pad(wav, (0, length * 441 - len(wav))).reshape(-1, 441)


def energy(x, n):
    return gaussian_filter1d(np.mean(frames(x, n) ** 2, axis=1), 5)


def candidates(mixed, primary, lead, backing, choir, corrected):
    """僅在持續多聲部干擾且分軌不一致的區域要求第二組主唱。"""
    n = len(primary)
    power = energy(lead.mean(1) + backing.mean(1), n)
    back = energy(backing.mean(1), n)
    side = energy((backing[:, 0] - backing[:, 1]) * .5, n)
    layered = ((power > .02 * np.percentile(power, 90)) &
               (back > power * .045) & (side > .04 * back))
    conflict = (mixed > 0) & (np.abs(semitones(primary, mixed)) > 2)
    exclude = maximum_filter1d(choir, 801)
    dense = (average(conflict) > .16) & (average(layered) > .5)
    mask = np.zeros(n, dtype=bool)
    for a, b in runs(join(dense & ~exclude, 190) & ~exclude):
        if b - a >= 750:
            mask[max(0, a - 250):b + 460] = True
    mask &= ~exclude
    if not mask.any():
        return mask

    # 第一輪已按頻譜找回高八度時，不再把同一批幀當成未解的衝突。
    # 保留原候選區的邊界與上下文，不把第二次分離切成許多短片段。
    recovered = conflict & (np.abs(semitones(corrected, mixed) - 12) < 1.5)
    remaining = conflict & ~recovered
    dense_remaining = average(remaining) > .16
    # 另看一秒內的集中衝突，避免長樂句把短暫的獨立應答稀釋。
    concentrated = average(remaining, 101) > .5
    # 合軌和第一主唱也可能一起跟到較低聲部。若仍有連續疊唱，
    # 且再高八度仍在主唱判定的 820 Hz 上限內，保留整句核對。
    lower = layered & (corrected > 0) & (corrected * 2 <= 820) & ~recovered
    sustained_low = average(lower, 161) > .75
    for a, b in runs(mask):
        if (recovered[a:b].sum() > remaining[a:b].sum()
                and dense_remaining[a:b].sum() < 160
                and not concentrated[a:b].any()
                and not sustained_low[a:b].any()):
            mask[a:b] = False
    return mask


def smooth_register(f0):
    """只在同一有聲區內修復短暫八度誤判，保留滑音、正常跳音及換氣。"""
    f = f0.copy()
    offsets = np.array([0., -12., 12.])
    for a, b in runs(f > 0):
        if b - a < 3:
            continue
        pitch = semitones(f[a:b], 440.)
        if (np.abs(np.diff(pitch)) < 6).all() and pitch.max() < 10:
            continue
        options = pitch[:, None] + offsets
        cost = (.105 * np.abs(offsets) + np.maximum(0., options - 9.) ** 2
                + np.maximum(0., -16. - options) ** 2)
        prev = np.zeros_like(options, dtype=int)
        for i in range(1, len(options)):
            jumps = np.abs(options[i, :, None] - options[i - 1])
            chain = cost[i - 1] + np.minimum(15., .29 * np.maximum(0., jumps - 1.35) ** 1.65)
            prev[i] = chain.argmin(1)
            cost[i] += chain.min(1)
        index = cost[-1].argmin()
        for i in reversed(range(len(options))):
            f[a + i] *= 2 ** (offsets[index] / 12)
            index = prev[i, index]
    middle = median_filter(f, 5)
    spike = (f > 0) & (middle > 0) & (np.abs(semitones(f, middle)) > 4)
    f[spike] = middle[spike]
    return f


def select_voice(current, other, allowed):
    """第二路須持續支持高聲部。以樂句為單位處理，不在同一個字中來回跳軌。"""
    alternative = smooth_register(np.where(allowed, other, 0))
    d = semitones(alternative, current)
    higher = (current > 0) & (alternative > 0) & (d > 3)
    evidence = ((average(higher) > .26) & (average(higher & (np.abs(d - 12) < 1.5)) > .12)
                & (average(alternative > 0) > .52))
    use = np.zeros(len(current), bool)
    # 兩端以較寬的條件找回同一樂句的其餘部分，避免切在母音之中。
    following = (average(higher) > .13) & (average(alternative > 0) > .45)
    for a, b in runs(join(following, 220) & allowed):
        if evidence[a:b].sum() >= 160:
            use[max(0, a - 65):b + 55] = True
    use &= allowed
    # 二次分離可能漏掉獨立應答或主唱。長間隙與兩側起音回到原判斷。
    for a, b in runs(alternative == 0):
        if b - a >= 18:
            use[a:b] = False
    for a, b in runs(use.copy()):
        if b - a < 150 or np.count_nonzero(higher[a:b]) < 12:
            use[a:b] = False
    result = np.where(use, alternative, current)
    mix = gaussian_filter1d(use.astype("f"), 2.3)
    return result, mix


def content_weight(first, second, current, alternate, choice):
    """同一段旋律保留子音細節。遇持續的低八度疊聲或孤立和聲，優先用乾淨的主唱。"""
    n = len(current)
    direct = energy(first.mean(1), n)
    focused = energy(second.mean(1), n)
    db = 10 * np.log10((focused + 1.e-12) / (direct + 1.e-12))
    octave = ((current > 0) & (alternate > 0)
              & (np.abs(semitones(alternate, current) - 12) < 1.3))
    sustained = np.clip((average(octave, 35) - .55) / .35, 0., 1.)
    gap = (alternate == 0) & (current > 0) & (db < -7)
    bridge = maximum_filter1d(average(gap, 9) > .6, 17)
    retain = .54 * (1. - .78 * sustained) * ~bridge
    return choice * (1. - gaussian_filter1d(retain, 3))
