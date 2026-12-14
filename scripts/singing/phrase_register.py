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
