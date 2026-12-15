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


def _connect_choir_notes(f0, primary, choir):
    """以短停頓兩側的音域為參考，只改已有音高的幀。"""
    result = f0.copy()
    voiced = np.flatnonzero(choir & (f0 > 0))
    if not len(voiced):
        return result
    ratio = 12 * np.log2(np.maximum(primary[voiced], .01) / f0[voiced])
    reliable = (primary[voiced] >= 110) & (primary[voiced] <= 820)
    upper = reliable & (np.abs(ratio) < 1.5)
    lower = reliable & (np.abs(ratio - 12) < 1.5)
    # 合軌跳上主唱又跳回低聲部。兩次切換都需要相鄰幀和主唱佐證。
    edges = np.flatnonzero(np.diff(np.r_[False, upper, False]))
    for start, stop in edges.reshape(-1, 2):
        if start < 2 or stop + 2 > len(voiced):
            continue
        if not (lower[start - 2:start].all() and lower[stop:stop + 2].all()):
            continue
        idx = voiced[start - 2:stop + 2]
        if idx[-1] - idx[0] > 35:
            continue
        gaps = np.diff(idx)
        # 無停頓的長音仍交由同一有聲段的規則處理。
        if stop - start > 5 and not np.any(gaps > 1):
            continue
        if (np.any(gaps[:2] != 1) or np.any(gaps[-2:] != 1)
                or gaps.max() > 9 or not choir[idx[0]:idx[-1] + 1].all()):
            continue
        if np.any(np.abs(12 * np.diff(np.log2(primary[idx]))) > 3):
            continue
        if abs(12 * np.log2(f0[idx[1]] / f0[idx[-2]])) > 5:
            continue
        fixed = f0[idx].copy()
        fixed[2:-2] *= .5
        if np.max(np.abs(12 * np.diff(np.log2(fixed)))) <= 3:
            result[idx[2:-2]] = fixed[2:-2]

    # 只有一次跳動的短尾音，前面至少需 100 ms 連續的低聲部佐證。
    for start, stop in edges.reshape(-1, 2):
        if start < 10 or stop - start > 8 or not lower[start - 10:start].all():
            continue
        idx = voiced[start - 10:stop]
        if idx[-1] - idx[0] != len(idx) - 1:
            continue
        if idx[-1] + 1 < len(f0) and f0[idx[-1] + 1] > 0:
            continue
        if np.max(np.abs(12 * np.diff(np.log2(primary[idx])))) > 2:
            continue
        tail = idx[10:]
        folded = f0[tail] * .5
        if np.ptp(12 * np.log2(np.r_[f0[idx[:10]], folded])) <= 2:
            result[tail] = folded

    # 短停頓後開頭的低八度：須和前一音、後續穩定音及當下主唱相符。
    for pos in np.flatnonzero(np.diff(voiced) > 1) + 1:
        if pos < 3 or voiced[pos] - voiced[pos - 1] > 9:
            continue
        idx = voiced[pos - 3:pos + 11]
        if len(idx) < 10 or not choir[idx[0]:idx[-1] + 1].all():
            continue
        if np.any(np.diff(idx[:3]) != 1) or np.ptp(12 * np.log2(result[idx[:3]])) > 2:
            continue
        for n in range(1, 6):
            onset, tail = idx[3:3 + n], idx[3 + n:9 + n]
            if len(tail) < 6 or tail[-1] - onset[0] != n + 5:
                break
            if not lower[pos:pos + n + 6].all():
                break
            raised = result[onset] * 2
            if np.ptp(12 * np.log2(np.r_[raised, result[tail]])) > 2:
                continue
            before = np.median(result[idx[:3]])
            if abs(12 * np.log2(raised[0] / before)) <= 3.5:
                result[onset] = raised
            break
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
        stable = stabilize_choir(candidate, primary, choir)
        return _connect_choir_notes(stable, primary, choir)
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
