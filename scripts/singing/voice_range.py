"""依聲線可用音域規劃八度。每幀 10 ms，音高單位 Hz，0 表示無聲。只用 numpy。"""

import numpy as np

# dfyUV100 的實測音域，換聲線時要重新量測。
SOFT_LO, SOFT_HI = 200., 740.  # 舒適區
FLOOR, CEIL = 150., 784.       # 低音軟下限、高音硬上限
# 粗音高嵌入只有 bin 51–194 受過訓練，更高的 bin 改用仍有諧波的 188。
TRAINED_BIN_HI, CLAMP_BIN = 194, 188
OCTAVES = np.array([-1, 0, 1])

# 最近一次 plan_register 的摘要。每首歌換聲時更新一次，供轉唱診斷檔讀取。
last_info = None


def _bins(f0):
    # 與 RVC 相同的 50–1100 Hz 編碼。
    lo, hi = 1127 * np.log(1 + np.array([50, 1100]) / 700)
    mel = 1127 * np.log(1 + f0 / 700)
    return np.rint(np.clip(1 + (mel - lo) * 254 / (hi - lo), 1, 255)).astype(np.int32)


def clamped_frames(f0):
    """pitch_bins 會夾限的幀數。"""
    return int(np.count_nonzero(_bins(f0) > TRAINED_BIN_HI))


def pitch_bins(f0):
    """RVC 的粗音高。只換嵌入，連續音高仍以原值送進聲碼器，旋律不變。"""
    bins = _bins(f0)
    bins[bins > TRAINED_BIN_HI] = CLAMP_BIN
    return bins


def _semitones(ratio):
    return 12 * np.log2(ratio)


def _cost(notes, low):
    """離開可用音域的半音數。只有界外才加階梯，150–200 Hz 是緩降。"""
    return (np.maximum(0, _semitones(low / notes)) + 4. * (notes < FLOOR)
            + 1.5 * np.maximum(0, _semitones(notes / SOFT_HI)) + 10. * (notes > CEIL))


def _phrases(f0):
    """至少 200 ms 無音高才分句，短暫斷音沿用同一個八度。"""
    voiced = np.flatnonzero(f0 > 0)
    if not len(voiced):
        return []
    result = []
    stack = np.split(voiced, np.flatnonzero(np.diff(voiced) > 20) + 1)[::-1]
    while stack:
        phrase = stack.pop()
        if phrase[-1] - phrase[0] >= 800:
            # 合軌的換氣常被和聲蓋住。超過 8 秒時，在中段最長且至少 120 ms 的停頓再切。
            gaps = np.diff(phrase)
            edge = len(phrase) // 5
            cut = edge + int(np.argmax(gaps[edge:len(phrase) - edge])) + 1
            if gaps[cut - 1] > 12:
                stack += [phrase[cut:], phrase[:cut]]
                continue
        result.append(phrase)
    return result


def _plan(pitch, result, info):
    phrases = _phrases(pitch)
    longs = [p for p in phrases if len(p) >= 35]
    if not longs:
        return
    notes = pitch[np.concatenate(longs)]
    # 全曲八度：整首先落進舒適區。移動本身有成本，兩可時維持原八度。
    # 若原曲高音端（p90）升八度會超過硬上限（常見於男女對唱或寬音域歌），
    # 就不把整首初值設成 +1，避免把高音段一起推爆而反覆尖刺折回。
    candidates = [k for k in OCTAVES if k <= 0 or np.percentile(notes, 90) * 2 <= CEIL]
    k0 = int(min(candidates, key=lambda k: (_cost(notes * 2. ** k, SOFT_LO).mean() + .75 * abs(k), abs(k))))
    # 樂句例外：只為界外的音換八度，150 Hz 以上的低音不計成本。
    seconds = np.array([len(p) for p in longs]) / 100
    median = np.array([np.median(pitch[p]) for p in longs])
    # 混音或密集和聲可能讓男女聲併成同一樂句，若句內已有明顯比例的高音（p85），
    # 升八度會把高音推破舒適區上限並觸發句內尖刺折回。
    upper = np.array([np.percentile(pitch[p], 85) for p in longs])
    unit = np.array([[_cost(pitch[p] * 2. ** k, FLOOR).sum() / 100 for k in OCTAVES] for p in longs])
    unit += .15 * np.abs(OCTAVES - k0) * seconds[:, None]
    # 樂句的中位音不可被移出可用音域；含明顯高音的樂句也不可升破舒適區上限。
    unit[median * .5 < FLOOR, 0] = np.inf
    unit[(median * 2 > CEIL) | (upper * 2 > SOFT_HI), 2] = np.inf
    best, back = unit[0], []
    change = OCTAVES[None, :] - OCTAVES[:, None]
    for i in range(1, len(longs)):
        gap = (longs[i][0] - longs[i - 1][-1]) / 100
        interval = _semitones(median[i] / median[i - 1])
        # 越靠近的兩句換八度越明顯。把原本較高的句子唱得比較低的句子還低更突兀。
        flipped = (abs(interval) > 2) & (np.sign(interval + 12 * change) != np.sign(interval))
        total = best[:, None] + (change != 0) * (3 * (1 + 2 * np.exp(-gap)) + 6. * flipped)
        back.append(total.argmin(0))
        best = total.min(0) + unit[i]
    path = [int(best.argmin())]
    for choice in back[::-1]:
        path.append(int(choice[path[-1]]))
    shifts = OCTAVES[path[::-1]]
    for phrase, k in zip(longs, shifts):
        result[phrase] *= 2. ** k
    # k0 只是規劃的起點，長句實際選的八度見 phrases。
    info.update(k0=k0, phrase_switches=int(np.count_nonzero(np.diff(shifts))),
                phrases={str(k): int(np.count_nonzero(shifts == k)) for k in OCTAVES})
    # 短片段的幀數不足以獨立判斷，沿用最近長句的八度。長句實際選的八度可能與 k0 不同，
    # 所以離得再遠也不改用 k0，否則片段會與整首差一個八度。
    starts = np.array([p[0] for p in longs])
    ends = np.array([p[-1] for p in longs])
    for phrase in phrases:
        if len(phrase) >= 35:
            continue
        k = shifts[int(np.maximum(starts - phrase[-1], phrase[0] - ends).argmin())]
        median = np.median(pitch[phrase])
        # 與長句相同：中位音不可被升到上限以上或降到下限以下，寧可留在原八度。
        if (k < 1 or median * 2 <= CEIL) and (k > -1 or median * .5 >= FLOOR):
            result[phrase] *= 2. ** k


def _protect_ceiling(result, info):
    """逐個音處理高於上限的音。只做整八度，不夾音高，免得與伴奏不合調。"""
    edges = np.flatnonzero(np.diff(np.r_[False, result > 0, False]))
    for start, stop in edges.reshape(-1, 2):
        voiced = result[start:stop]
        # 有聲段內 7 個半音以上的跳動是音與音的交界（或偵測到的八度錯位），折回不越過交界，
        # 同一段裡的低音才不會被一起壓到下限以下。
        jumps = np.flatnonzero(np.abs(_semitones(voiced[1:] / voiced[:-1])) >= 7) + 1
        for a, b in zip(np.r_[0, jumps], np.r_[jumps, len(voiced)]):
            notes = voiced[a:b]
            if b - a <= 14 and notes.min() > CEIL:
                # 整個音都越界且不到 150 ms 是八度尖刺。平滑越界的顫音逐幀折回會變成反覆翻八度。
                while notes.max() > CEIL:
                    notes *= .5
                info["spikes"] += 1
            # 累計 150 ms 以上越界時整個音降八度，更短的平滑越界留給粗音高夾限。
            # 降了會讓這個音的中位低於下限時不降，與樂句的規則一致。
            while np.count_nonzero(notes > CEIL) >= 15 and np.median(notes) * .5 >= FLOOR:
                notes *= .5
                info["folded"] += 1


def _switches(f0, result):
    """輸出相對輸入實際移動的八度：各八度的幀比例，以及相鄰有聲幀之間換八度的次數。"""
    voiced = np.flatnonzero(f0 > 0)
    moved = np.rint(np.log2(result[voiced] / f0[voiced])).astype(int)
    at = np.flatnonzero(np.diff(moved))
    gap = voiced[at + 1] - voiced[at] - 1
    # 換句的停頓至少 200 ms。更短的是句內換八度，1.2 秒內的聽得出前後不連貫。
    return dict(octaves={str(k): round(float(np.mean(moved == k)), 4) for k in np.unique(moved)},
                switches=len(at), switches_near=int(np.count_nonzero(gap <= 120)),
                switches_abrupt=int(np.count_nonzero(gap < 20)))


def _summary(f0):
    notes = f0[f0 > 0]
    if not len(notes):
        return dict(voiced=0, p5=0., p50=0., p95=0., below_floor=0., above_ceil=0.)
    p5, p50, p95 = (round(float(q), 1) for q in np.percentile(notes, [5, 50, 95]))
    return dict(voiced=len(notes), p5=p5, p50=p50, p95=p95,
                below_floor=round(float(np.mean(notes < FLOOR)), 4),
                above_ceil=round(float(np.mean(notes > CEIL)), 4))


def plan_register(f0, enabled=True):
    """回傳只做整八度移動的音高與摘要。輸入為去掉鏡射補邊、已校音的音高，不會被修改。"""
    global last_info
    # 無限大會讓折回的迴圈停不下來，NaN 則得到無意義的粗音高。
    if not np.isfinite(f0).all():
        raise ValueError("invalid pitch")
    result = f0.copy()
    info = dict(planned=bool(enabled), k0=0, phrases={str(k): 0 for k in OCTAVES},
                phrase_switches=0, spikes=0, folded=0)
    if enabled:
        _plan(f0.astype(float), result, info)
        _protect_ceiling(result, info)
    info.update(_switches(f0, result), before=_summary(f0), after=_summary(result),
                clamped=clamped_frames(result))
    last_info = info
    return result, info
