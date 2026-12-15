"""延續已確認的低音樂句。每幀 10 ms，音高單位 Hz，0 表示無聲。"""

import numpy as np


def _ease_pickup(notes):
    """換回原八度時，只收窄開頭短暫下探、隨即回到穩定長音的滑音。"""
    # 前 450 ms 不跨越換氣；保留原有的高音、顫音與後續旋律。
    if len(notes) < 45 or not np.all(notes[:45] > 0):
        return
    pitch = notes[:45].astype(float)
    stable = pitch[26:39]
    target = np.median(stable)
    if not 205 < target < 325 or np.percentile(pitch[:14], 70) > .78 * target:
        return
    if np.max(np.abs(12 * np.log2(stable / target))) > 1.15:
        return
    if np.min(pitch[:26]) < .5 * target or np.max(np.abs(12 * np.diff(np.log2(pitch[:27])))) > 3:
        return
    landing = np.flatnonzero(pitch > .96 * target)
    if not len(landing) or landing[0] > 31:
        return
    # 在半音尺度收窄約 2/3 的下探，最後 60 ms 逐步回到原曲。
    width = int(landing[0]) + 3
    depth = np.maximum(0., np.log2(target / pitch[:width]))
    taper = np.minimum(1., (width - np.arange(width)) / 6.)
    notes[:width] = pitch[:width] * 2 ** (.67 * depth * taper)


def extend_low_phrases(raw, raised):
    """銜接低音主歌內跨換氣的樂句。輸入為去掉鏡射補邊的原音高和升調結果。"""
    result = raised.copy()
    voiced = np.flatnonzero(raw > 0)
    if not len(voiced) or not np.any(raised > raw):
        return result

    # 與原有升調一致，連續 200 ms 無音高才分句。短雜訊不作為銜接依據。
    groups = np.split(voiced, np.flatnonzero(np.diff(voiced) > 20) + 1)
    phrases = [q for q in groups if len(q) >= 35]
    for prev, curr in zip(phrases, phrases[1:]):
        # 只沿用已有的升調，避免孤立低音或遠處另一段主歌誤觸發。
        if len(prev) < 150 or curr[0] - prev[-1] > 120:
            continue
        if not np.all(result[prev] == raw[prev] * 2) or not np.all(result[curr] == raw[curr]):
            continue
        notes = raw[curr]
        # 以換氣前後各 380 ms 的原始中位音判斷銜接，保留真正的大跳。
        before = np.median(raw[prev[-38:]])
        after = np.median(notes[:38])
        jump = 12 * np.log2(after / before)
        if abs(jump) >= 5.5:
            continue
        median, high = np.percentile(notes, [50, 95])
        if len(curr) >= 150 and median <= 215 and high <= 320 and np.max(notes) <= 350:
            result[curr] *= 2
        elif median > 215:
            _ease_pickup(result[curr[0]:curr[-1] + 1])
    return result


def stabilize_choir(f0, primary, choir):
    """同一有聲段內反覆換聲部時，以主唱辨識八度，沿用周圍的音域。"""
    if f0.shape != primary.shape or f0.shape != choir.shape:
        raise ValueError("unaligned choir pitch")
    result = f0.copy()
    edges = np.flatnonzero(np.diff(np.r_[False, f0 > 0, False]))
    for start, stop in edges.reshape(-1, 2):
        if stop - start < 12 or not choir[start:stop].all():
            continue
        mixed = f0[start:stop]
        lead = primary[start:stop]
        # 不跨越無聲段，也不修正主唱本身有斷點或大跳的唱法。
        if not np.all((lead >= 110) & (lead <= 820)):
            continue
        if np.max(np.abs(12 * np.diff(np.log2(lead)))) > 3:
            continue
        delta = 12 * np.log2(lead / mixed)
        lower = np.abs(delta - 12) < 1.5
        upper = np.abs(delta) < 1.5
        if not (lower | upper).all() or np.count_nonzero(np.diff(lower)) < 2:
            continue
        # 沿用合軌的轉音。比較上下兩個解與前後各 400 ms 的距離。
        high = mixed * np.where(lower, 2., 1.)
        if np.max(np.abs(12 * np.diff(np.log2(high)))) > 3:
            continue
        before = f0[max(0, start - 40):start]
        after = f0[stop:stop + 40]
        left, right = before[before > 0], after[after > 0]
        if min(len(left), len(right)) < 6:
            continue
        # 兩側都明顯偏向同一個八度才採用，避免壓低真正的換調。
        anchors = np.array([np.median(left), np.median(right)])
        offset = 12 * np.log2(np.median(high) / anchors)
        if np.all(offset > 7.5) and np.all(offset < 16.5):
            result[start:stop] = high * .5
        elif np.all(np.abs(offset) < 4.5):
            result[start:stop] = high
    return result


def recover_short_dips(f0, primary, choir=None):
    """只採用有主唱佐證的短暫下墜。極低音可能連主唱也跟錯八度。"""
    if f0.shape != primary.shape:
        raise ValueError("unaligned primary pitch")
    candidate = repair_octave_blips(f0)
    raised = candidate > f0
    agrees = (primary > 0) & (np.abs(12 * np.log2((candidate + .01) / (primary + .01))) < 1.5)
    supported = raised & ((f0 < 130) | agrees)
    # 每次下墜都要整段通過，保留只有部分幀符合的滑音與原有高音。
    edges = np.flatnonzero(np.diff(np.r_[False, candidate != f0, False]))
    for start, stop in edges.reshape(-1, 2):
        if not supported[start:stop].all():
            candidate[start:stop] = f0[start:stop]
    # 先處理可確認的短暫下墜，免得把單一低音誤當成反覆換聲部。
    if choir is not None and np.any(choir):
        return stabilize_choir(candidate, primary, choir)
    return candidate


def repair_octave_blips(f0):
    """只修正有聲段內 10～50 ms 的八度誤判，保留轉音和無聲幀。"""
    result = f0.copy()
    edges = np.flatnonzero(np.diff(np.r_[False, f0 > 0, False]))
    for start, stop in edges.reshape(-1, 2):
        # 兩側各需兩幀作為穩定的音高參考，不能跨越子音或換氣。
        pitch = 12 * np.log2(f0[start:stop].astype(float))
        i = 2
        while i + 2 < len(pitch):
            if abs(pitch[i] - pitch[i - 1]) <= 8 or abs(pitch[i - 1] - pitch[i - 2]) > 1.8:
                i += 1
                continue
            for j in range(i + 1, min(i + 6, len(pitch) - 1)):
                if abs(pitch[j - 1] - pitch[j]) < 8 or abs(pitch[j + 1] - pitch[j]) > 1.8:
                    continue
                if abs(pitch[j] - pitch[i - 1]) > min(5.5, 1.7 * (j - i + 1)):
                    continue
                # 連線只用於判別八度。中間正確的幀保留，誤判幀只乘二或除二。
                guide = np.linspace(pitch[i - 1], pitch[j], j - i + 2)[1:-1]
                delta = pitch[i:j] - guide
                octaves = np.rint(delta / 12)
                if not octaves[0] or not octaves[-1] or np.any(np.abs(octaves) > 1):
                    continue
                if np.any(np.abs(delta - 12 * octaves) > 1.5):
                    continue
                section = slice(start + i, start + j)
                result[section] = result[section] * np.exp2(-octaves)
                pitch[i:j] -= 12 * octaves
                i = j
                break
            i += 1
    return result
