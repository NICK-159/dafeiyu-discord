"""由分軌產生舞台用的表演譜（音高、拍點、段落能量、母音嘴形）。只用 CPU，不載入模型。

用法：python performance.py <轉唱工作目錄>
讀取 frames、lead.wav、music.wav 與選用的 vocal.rms，寫出 vocal.perf。

舊快取只剩成品時：python performance.py --mix <成品 wav> [--rms <人聲強度>] --out <輸出 .perf>
拍點與能量直接取自成品；音高只能從混音的中置聲部推估，比分軌粗略，且需要 --rms 才知道哪裡有人聲。
"""
import json
import math
import os
import sys
import warnings
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.ndimage import gaussian_filter1d, uniform_filter1d
from scipy.signal import resample_poly

RATE = 48000          # frames 檔記錄的取樣率
FRAME = RATE // 20    # 與 vocal.rms 相同，每 50 ms 一格
FRAME_MS = 50
ENERGY_MS = 500
WORK = 22050          # 分析用取樣率
F_MIN, F_MAX = 80., 1000.
PITCH_WINDOW = 1536   # 約 70 ms，80 Hz 仍有五個週期
HOP = 256             # 起音強度每 11.6 ms 一點
BPM_MIN, BPM_MAX = 60., 180.

# 五個母音的典型共振峰（Hz，偏女聲）與對應嘴形。
FORMANTS = np.array([
    [850, 1400, 2850],  # あ
    [320, 2600, 3300],  # い
    [370, 1250, 2650],  # う
    [530, 2200, 2900],  # え
    [520, 920, 2800],   # お
], dtype="f8")
BANDWIDTHS = np.array([130., 170., 260.])
VOWEL_SPREAD = np.array([.1, 1., -.75, .65, -.85])
VOWEL_OPEN = np.array([1., .1, .1, .55, .55])
TRACT_SCALES = (.82, .9, 1., 1.08, 1.16)  # 聲道長短讓整組共振峰一起平移
VOWEL_WINDOW = 1024   # 約 46 ms
VOWEL_FFT = 4096
VOWEL_TOP = 4200.
SHARPNESS = 8.        # 與範本差多少 dB² 時可能性降為 1/e


def load(path, seconds):
    """讀成單聲道並降到分析取樣率；分軌為了模型上下文可能補長，依原曲長度裁回。"""
    audio, rate = sf.read(path, dtype="float32", always_2d=True)
    mono = audio.mean(axis=1)
    del audio
    mono = mono[:int(math.ceil(seconds * rate))]
    if rate != WORK:
        g = math.gcd(WORK, rate)
        mono = resample_poly(mono, WORK // g, rate // g).astype("f")
    n = int(round(seconds * WORK))
    if len(mono) < n:
        mono = np.pad(mono, (0, n - len(mono)))
    return mono[:n]


def block_rms(x, size, count):
    x = x[:count * size]
    if len(x) < count * size:
        x = np.pad(x, (0, count * size - len(x)))
    return np.sqrt(np.mean(x.reshape(count, size).astype("f8") ** 2, axis=1))


def yin(audio, count, limit=.35):
    """向量化 YIN。回傳每格的頻率（Hz，0 為無聲）；limit 越小越只留週期性強的格子。"""
    hop = WORK * FRAME_MS // 1000 if WORK * FRAME_MS % 1000 == 0 else None
    lo, hi = int(WORK / F_MAX), int(math.ceil(WORK / F_MIN))
    size = 1 << (PITCH_WINDOW + hi).bit_length()
    f0 = np.zeros(count)
    half = PITCH_WINDOW // 2
    padded = np.pad(audio, (half, half + PITCH_WINDOW))
    for start in range(0, count, 2048):
        stop = min(count, start + 2048)
        # 視窗中心對準該格中點。
        if hop:
            centres = np.arange(start, stop) * hop + hop // 2
        else:
            centres = np.round((np.arange(start, stop) + .5) * WORK * FRAME_MS / 1000).astype(int)
        centres = np.minimum(centres, len(audio))
        x = padded[centres[:, None] + np.arange(PITCH_WINDOW)].astype("f8")
        x -= x.mean(axis=1, keepdims=True)
        spec = np.fft.rfft(x, size, axis=1)
        acf = np.fft.irfft(spec * spec.conj(), size, axis=1)[:, :hi + 2]
        power = np.concatenate([np.zeros((len(x), 1)), np.cumsum(x * x, axis=1)], axis=1)
        lags = np.arange(hi + 2)
        # d(τ) = Σ (x[j] - x[j+τ])²，j 取 0..W-τ-1。
        diff = power[:, PITCH_WINDOW - lags] + power[:, -1:] - power[:, lags] - 2 * acf
        diff = np.maximum(diff, 0)
        diff[:, 0] = 0
        running = np.cumsum(diff[:, 1:], axis=1) / np.arange(1, hi + 2)
        cmnd = np.ones_like(diff)
        cmnd[:, 1:] = diff[:, 1:] / np.maximum(running, 1e-12)
        body = cmnd[:, lo:hi + 1]
        dip = (body < .15) & (body <= cmnd[:, lo - 1:hi]) & (body <= cmnd[:, lo + 1:hi + 2])
        first = np.where(dip.any(axis=1), dip.argmax(axis=1), body.argmin(axis=1)) + lo
        rows = np.arange(len(x))
        depth = cmnd[rows, first]
        a, b, c = cmnd[rows, first - 1], depth, cmnd[rows, first + 1]
        curve = a - 2 * b + c
        shift = np.where(curve > 1e-12, .5 * (a - c) / np.maximum(curve, 1e-12), 0)
        period = first + np.clip(shift, -1, 1)
        loud = power[:, -1] / PITCH_WINDOW > 1e-9
        voiced = loud & (depth < limit) & (first > lo) & (first < hi)
        f0[start:stop] = np.where(voiced, WORK / period, 0)
    return f0


def nan_median(values, width):
    pad = width // 2
    view = np.lib.stride_tricks.sliding_window_view(np.pad(values, pad, constant_values=np.nan), width)
    known = np.isfinite(view).sum(axis=1)
    # 整窗都沒有音高時 nanmedian 會發出警告，這裡就是要它回傳 nan。
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        median = np.nanmedian(view, axis=1)
    return median, known


def clean_pitch(f0, audible):
    """轉成 MIDI，修掉八度跳動與單格跳點，只留聽得見人聲的格子。"""
    midi = np.full(len(f0), np.nan)
    voiced = f0 > 0
    midi[voiced] = 69 + 12 * np.log2(f0[voiced] / 440)
    # 約 0.75 秒的鄰近中位數當參考，偏離接近整數個八度才折回。
    around, _ = nan_median(midi, 15)
    octaves = np.round((midi - around) / 12)
    near = np.abs(midi - around - 12 * octaves) < 2
    fold = np.isfinite(around) & voiced & near & (octaves != 0)
    midi[fold] -= 12 * octaves[fold]
    smooth, known = nan_median(midi, 5)
    # 五格內至少三格有音高才算數：補上一兩格的漏音，也丟掉孤立的雜訊。
    keep = audible & (known >= 3)
    out = np.where(keep, smooth, 0)
    out = np.where(np.isfinite(out), out, 0)
    return np.round(out, 1)


def read_levels(path, count):
    try:
        data = np.fromfile(path, dtype="<f4")
    except OSError:
        return None
    if len(data) == count and np.all(np.isfinite(data)):
        return data.astype("f8")


def audible(levels):
    active = levels[levels > 1e-5]
    if not len(active):
        return np.zeros(len(levels), bool)
    return levels >= .08 * np.percentile(active, 95)


def audibility(job, count, lead):
    """轉唱後的人聲強度優先；沒有時退回分離主唱自身的能量。"""
    levels = read_levels(job / "vocal.rms", count)
    if levels is None:
        levels = block_rms(lead, WORK * FRAME_MS // 1000, count)
    return audible(levels)


def harmonic_peaks(audio, f0, cells):
    """每格在各泛音附近取峰值，回傳（頻率, dB, 是否有效），形狀為（格數, 泛音數）。

    歌聲音高一高泛音就很稀疏，直接估頻譜包絡會在泛音之間亂猜；只在真正有泛音的地方比對。
    """
    step = WORK / VOWEL_FFT
    top = max(1, int(VOWEL_TOP / f0.min()))
    half = VOWEL_WINDOW // 2
    padded = np.pad(audio, (half, half + VOWEL_WINDOW))
    window = np.hanning(VOWEL_WINDOW)
    centres = np.round((cells + .5) * WORK * FRAME_MS / 1000).astype(int)
    magnitude = np.abs(np.fft.rfft(padded[np.minimum(centres, len(audio))[:, None] + np.arange(VOWEL_WINDOW)]
                                   * window, VOWEL_FFT, axis=1))
    harmonics = np.arange(1, top + 1)
    target = f0[:, None] * harmonics
    # 音高估計與顫音都有誤差，在 ±0.25 個基頻內找最高點。
    reach = np.maximum(1, (.25 * f0 / step).astype(int))
    offsets = np.arange(-reach.max(), reach.max() + 1)
    index = np.rint(target / step).astype(int)[:, :, None] + offsets
    index = np.clip(index, 0, magnitude.shape[1] - 1)
    values = magnitude[np.arange(len(f0))[:, None, None], index]
    values = np.where(np.abs(offsets)[None, None, :] <= reach[:, None, None], values, -1)
    best = values.argmax(axis=2)
    frequency = np.take_along_axis(index, best[:, :, None], 2)[:, :, 0] * step
    level = 20 * np.log10(np.maximum(np.take_along_axis(values, best[:, :, None], 2)[:, :, 0], 1e-7))
    return frequency, level, target <= VOWEL_TOP


def envelope_db(frequency, formants):
    """串接二階共振器在指定頻率上的增益。"""
    total = 0
    for centre, width in zip(formants, BANDWIDTHS):
        power = centre ** 2 + (width / 2) ** 2
        total = total + 20 * np.log10(power / np.sqrt(
            ((frequency - centre) ** 2 + (width / 2) ** 2) * ((frequency + centre) ** 2 + (width / 2) ** 2)))
    return total


def vowel_distance(frequency, level, weight, formants):
    """扣掉整體音量與頻譜傾斜（聲帶、麥克風、混音 EQ）後的加權均方差。"""
    residual = level - envelope_db(frequency, formants)
    x = np.log2(np.maximum(frequency, 50.) / 1000)
    total = weight.sum(axis=1)
    mean_x = (weight * x).sum(axis=1) / total
    mean_r = (weight * residual).sum(axis=1) / total
    dx = x - mean_x[:, None]
    # 泛音很少時傾斜容易吸走母音差異，以先驗拉住並限制幅度。
    slope = (weight * dx * (residual - mean_r[:, None])).sum(axis=1) / ((weight * dx * dx).sum(axis=1) + 1.5)
    error = np.abs(residual - mean_r[:, None] - np.clip(slope, -9, 9)[:, None] * dx)
    # Huber：單一泛音的雜訊或反共振不該決定整格。
    huber = np.where(error < 12, error ** 2, 24 * error - 144)
    return (weight * huber).sum(axis=1) / total


def smooth_track(values, confidence):
    """三格中位數去掉單格跳動，再輕微平滑；母音轉換約 100 ms 內跟上。"""
    padded = np.pad(values, 1, mode="edge")
    median = np.median(np.lib.stride_tricks.sliding_window_view(padded, 3), axis=1)
    out = np.convolve(np.pad(median, 1, mode="edge"), [.2, .6, .2], mode="valid")
    return np.where(confidence > 0, out, 0)


def mouth_shapes(lead, f0, heard):
    """回傳每格的（spread, open）；f0 為 YIN 結果，0 表示沒有週期性（子音、氣音、靜音）。"""
    count = len(f0)
    spread, opening = np.zeros(count), np.full(count, .5)
    frames = np.flatnonzero((f0 > 0) & heard)
    if not len(frames):
        return spread, opening
    pitch = f0[frames]
    peaks, levels, valid = [], [], []
    for start in range(0, len(frames), 1024):
        part = frames[start:start + 1024]
        p, l, v = harmonic_peaks(lead, f0[part], part)
        peaks.append(p), levels.append(l), valid.append(v)
    width = max(p.shape[1] for p in peaks)
    frequency, level, valid = (np.vstack([np.pad(a, ((0, 0), (0, width - a.shape[1]))) for a in group])
                               for group in (peaks, levels, valid))
    loudest = np.where(valid, level, -200).max(axis=1, keepdims=True)
    # 比最強泛音低太多的多半是雜訊底，權重調低。
    weight = np.where(valid, np.clip((level - loudest + 45) / 30, .03, 1), 0)
    distances = [np.stack([vowel_distance(frequency, level, weight, f * scale) for f in FORMANTS], axis=1)
                 for scale in TRACT_SCALES]
    # 整首用同一個聲道比例：取平均最貼合的那組。
    distance = min(distances, key=lambda d: np.minimum(d.min(axis=1), 200).mean())
    closest = distance.min(axis=1)
    likely = np.exp(-(distance - closest[:, None]) / SHARPNESS)
    likely /= likely.sum(axis=1, keepdims=True)
    # 音高越高泛音越稀疏、越不像任何母音時，都往中性收。
    confidence = np.clip((800 - pitch) / 400, 0, 1) * np.clip((150 - closest) / 100, 0, 1)

    def spread_out(value, neutral, limit):
        """用整首分佈置中並放大；增益有上下限，才不會把小抖動放大成亂動。"""
        sure = value[confidence > .5]
        if len(sure) < 20:
            return value - neutral
        centre = np.clip(np.median(sure), neutral - limit, neutral + limit)
        gain = np.clip(2 * limit / max(np.percentile(np.abs(sure - centre), 90), 1e-3), 1, 1.8)
        return (value - centre) * gain

    shape, gape = np.zeros(count), np.zeros(count)
    reliability = np.zeros(count)
    reliability[frames] = confidence
    shape[frames] = spread_out(likely @ VOWEL_SPREAD, 0., .4) * confidence
    gape[frames] = spread_out(likely @ VOWEL_OPEN, .5, .2) * confidence
    spread = np.clip(smooth_track(shape, reliability), -1, 1)
    opening = np.clip(.5 + smooth_track(gape, reliability), 0, 1)
    return spread, opening


MIX_GRID = 48 + np.arange(32 * 5) / 5   # MIDI 48–80，每半音五格
MIX_CONFIDENCE = 8.                     # 實測低於此值時錯音明顯變多


def centre_salience(left, right, count):
    """只留左右聲道一致（置中）的頻譜，對每個候選音高累加各泛音的強度。"""
    size, padded_size = 2048, 4096
    window = np.hanning(size).astype("f")
    step = WORK / padded_size
    harmonics = np.arange(1, 9)
    position = 440 * 2 ** ((MIX_GRID[:, None] - 69) / 12) * harmonics / step
    weight = (.84 ** (harmonics - 1) * (position < 5000 / step)).astype("f")
    index = np.floor(position).astype(int)
    part = (position - index).astype("f")
    left = np.pad(left, (size // 2, size // 2 + size))
    right = np.pad(right, (size // 2, size // 2 + size))
    salience = np.zeros((count, len(MIX_GRID)), "f")
    for start in range(0, count, 1024):
        stop = min(count, start + 1024)
        centres = np.round((np.arange(start, stop) + .5) * WORK * FRAME_MS / 1000).astype(int)
        frames = np.minimum(centres, len(left) - 2 * size)[:, None] + np.arange(size)
        a = np.fft.rfft(left[frames] * window, padded_size, axis=1)
        b = np.fft.rfft(right[frames] * window, padded_size, axis=1)
        alike = np.clip(2 * (a * b.conj()).real / (np.abs(a) ** 2 + np.abs(b) ** 2 + 1e-12), 0, 1)
        spectrum = (np.abs(a + b) / 2 * alike ** 4) ** .6
        spectrum[:, :int(100 / step)] = 0  # 貝斯與大鼓也置中，先去掉基音
        salience[start:stop] = ((spectrum[:, index] * (1 - part) + spectrum[:, index + 1] * part) * weight).sum(-1)
    return salience


def mix_pitch(left, right, levels):
    """從成品混音推估主唱音高（Hz）。沒把握或沒有人聲的格子為 0。"""
    count = len(levels)
    salience = centre_salience(left, right, count)
    emission = salience / (salience.max(axis=1, keepdims=True) + 1e-9)
    # 以動態規劃找一條平滑的旋律線，避免逐格在人聲與伴奏之間跳來跳去。
    bins = np.arange(len(MIX_GRID))
    move = -.012 * np.minimum(np.abs(bins[:, None] - bins[None]), 40)
    score = emission[0].astype("f8")
    back = np.zeros(salience.shape, np.int16)
    for t in range(1, count):
        options = score[None, :] + move
        back[t] = options.argmax(axis=1)
        score = options.max(axis=1) + emission[t]
    path = np.zeros(count, int)
    path[-1] = int(score.argmax())
    for t in range(count - 1, 0, -1):
        path[t - 1] = back[t, path[t]]
    peak = salience[np.arange(count), path]
    confident = peak > MIX_CONFIDENCE * (np.median(salience, axis=1) + 1e-9)
    return np.where(confident & audible(levels), 440 * 2 ** ((MIX_GRID[path] - 69) / 12), 0)


def onset_strength(audio):
    """對數頻帶的頻譜通量，扣掉局部平均後只留正值。"""
    size = 1024
    window = np.hanning(size).astype("f")
    frames = 1 + len(audio) // HOP
    padded = np.pad(audio, (size // 2, size // 2 + HOP))
    # 513 個頻點併成約 40 個近似對數寬度的頻帶，降低顫音造成的假起音。
    edges = np.unique(np.round(np.geomspace(2, size // 2, 41)).astype(int))
    flux = np.zeros(frames)
    previous = None
    for start in range(0, frames, 4096):
        stop = min(frames, start + 4096)
        index = np.arange(start, stop)[:, None] * HOP + np.arange(size)
        mag = np.abs(np.fft.rfft(padded[index] * window, axis=1)).astype("f")
        bands = np.log1p(100 * np.add.reduceat(mag, edges[:-1], axis=1))
        joined = bands if previous is None else np.vstack([previous, bands])
        rise = np.maximum(joined[1:] - joined[:-1], 0).sum(axis=1)
        flux[start + (previous is None):stop] = rise
        previous = bands[-1:]
    fps = WORK / HOP
    flux -= uniform_filter1d(flux, int(fps), mode="nearest")
    flux = np.maximum(flux, 0)
    deviation = flux.std()
    return flux / deviation if deviation > 1e-9 else np.zeros(frames)


def autocorrelation(x, limit):
    size = 1 << (len(x) + limit).bit_length()
    spec = np.fft.rfft(x - x.mean(), size)
    acf = np.fft.irfft(spec * spec.conj(), size)[:limit]
    return acf / acf[0] if acf[0] > 1e-12 else np.zeros(limit)


def peak_near(acf, lag):
    """在 lag 附近找峰並做拋物線內插，回傳（精確位置, 高度）。"""
    centre = int(round(lag))
    lo, hi = max(1, centre - 2), min(len(acf) - 2, centre + 2)
    if hi < lo:
        return lag, 0.
    i = lo + int(np.argmax(acf[lo:hi + 1]))
    a, b, c = acf[i - 1], acf[i], acf[i + 1]
    curve = a - 2 * b + c
    shift = .5 * (a - c) / curve if curve < -1e-12 else 0.
    return i + float(np.clip(shift, -1, 1)), float(b)


def estimate_tempo(onset):
    """回傳（拍長（格）, 峰值顯著度）。找不到時拍長為 0。"""
    fps = WORK / HOP
    shortest, longest = fps * 60 / BPM_MAX, fps * 60 / BPM_MIN
    limit = int(longest * 4) + 4
    if len(onset) < limit * 2:
        return 0., 0.
    acf = autocorrelation(onset, limit)
    lags = np.arange(int(math.floor(shortest)), int(math.ceil(longest)) + 1)
    # 拍長的整數倍也該有峰；只看單一延遲容易被切分音帶走。
    comb = np.zeros(len(lags))
    for i, lag in enumerate(lags):
        comb[i] = np.mean([peak_near(acf, lag * k)[1] for k in (1, 2, 3, 4)]) if acf[lag] > 0 else 0
    # 倍速與半速同樣合理時偏向 120 BPM 附近。
    prior = np.exp(-.5 * np.log2(60 * fps / lags / 120) ** 2)
    score = comb * prior
    best = int(np.argmax(score))
    if comb[best] <= 0:
        return 0., 0.
    # 用四倍延遲的峰位置回推，速度解析度提高四倍。
    period = lags[best]
    for k in (1, 2, 4):
        period = peak_near(acf, period * k)[0] / k
    spread = np.median(np.abs(comb - np.median(comb))) + 1e-6
    salience = min(comb[best], (comb[best] - np.median(comb)) / (6 * spread))
    return period, float(salience)


def track_beats(onset, period, tightness=100.):
    """Ellis 的動態規劃拍點追蹤。"""
    local = gaussian_filter1d(onset, max(1., period / 32), mode="constant")
    n = len(local)
    score = local.copy()
    back = np.full(n, -1)
    offsets = np.arange(-int(round(2 * period)), -int(round(period / 2)) + 1)
    penalty = -tightness * np.log(-offsets / period) ** 2
    floor = .01 * local.max()
    started = False
    for t in range(n):
        first = t + offsets[0]
        skip = max(0, -first)
        if skip < len(offsets):
            candidates = score[first + skip:t + offsets[-1] + 1] + penalty[skip:]
            best = int(np.argmax(candidates))
            # 第一個明顯起音之前不接前一拍，避免開頭靜音被排滿拍點。
            if started or local[t] > floor:
                started = True
                score[t] = local[t] + candidates[best]
                back[t] = first + skip + best
    tail = score[max(0, n - int(round(period))):]
    t = n - len(tail) + int(np.argmax(tail))
    beats = []
    while t >= 0:
        beats.append(t)
        t = back[t]
    beats = np.array(beats[::-1])
    # 去掉頭尾落在靜音上的拍點。
    strong = local[beats] > .1 * np.sqrt(np.mean(local[beats] ** 2))
    if not strong.any():
        return beats[:0], local
    keep = np.flatnonzero(strong)
    return beats[keep[0]:keep[-1] + 1], local


def detect_beats(music, seconds):
    """回傳（拍點毫秒, bpm）；不可靠時為空陣列與 0。"""
    if seconds < 8 or np.sqrt(np.mean(music.astype("f8") ** 2)) < 1e-4:
        return [], 0.
    onset = onset_strength(music)
    period, salience = estimate_tempo(onset)
    if period <= 0 or salience < .2:
        return [], 0.
    beats, local = track_beats(onset, period)
    if len(beats) < 8:
        return [], 0.
    # 拍點上的起音要明顯強於全曲平均；切分音常落在兩拍中間，不拿中點來比。
    contrast = local[beats].mean() / (local.mean() + 1e-9)
    steady = np.std(np.diff(beats)) / period
    if contrast < 2.5 or steady > .2:
        return [], 0.
    fps = WORK / HOP
    # 分析窗在起音真正出現前就先看到它，實測約早一格，補回來。
    times = np.round((beats + 1) * 1000 / fps).astype(int)
    times = np.unique(times[(times >= 0) & (times < int(seconds * 1000))])
    if len(times) < 8:
        return [], 0.
    return times.tolist(), round(60 * fps / period, 1)


def section_energy(audio, seconds):
    """每 500 ms 的響度，平滑後用全曲百分位拉到 0–1。"""
    count = max(1, int(math.ceil(round(seconds * 1000, 6) / ENERGY_MS)))
    level = block_rms(audio, WORK * ENERGY_MS // 1000, count)
    if level.max() < 1e-4:
        return [0.] * count
    db = 20 * np.log10(np.maximum(level, 1e-5))
    db = gaussian_filter1d(db, 3, mode="nearest")  # 約三到四秒的窗
    low, high = np.percentile(db, 10), np.percentile(db, 95)
    if high - low < 1:
        return [.5] * count
    value = .1 + .9 * (db - low) / (high - low)
    return np.round(np.clip(value, 0, 1), 2).tolist()


def load_stereo(path):
    """成品的左右聲道（分析取樣率）與換算成 48 kHz 的取樣數。"""
    audio, rate = sf.read(path, dtype="float32", always_2d=True)
    if not len(audio):
        raise ValueError("empty mix")
    frames = int(round(len(audio) * RATE / rate))
    g = math.gcd(WORK, rate)
    n = int(round(frames / RATE * WORK))

    def channel(i):
        x = resample_poly(audio[:, i], WORK // g, rate // g).astype("f")
        return np.pad(x, (0, max(0, n - len(x))))[:n]

    return channel(0), channel(-1), frames


def summary(pitch, beats, bpm, energy):
    voiced = pitch[pitch > 0]
    low, high = (np.percentile(voiced, [10, 90]) if len(voiced) else (0., 0.))
    return {
        "version": 1, "frameMs": FRAME_MS, "pitch": pitch.tolist(),
        "pitchLow": round(float(low), 1), "pitchHigh": round(float(high), 1),
        "energyMs": ENERGY_MS, "energy": energy, "beats": beats, "bpm": bpm,
    }


def analyse_mix(mix, rms=None):
    left, right, frames = load_stereo(mix)
    count = -(-frames // FRAME)
    seconds = frames / RATE
    middle = (left + right) / 2
    # 沒有人聲強度就無從分辨人聲與伴奏的旋律，寧可不給音高。
    levels = read_levels(rms, count) if rms else None
    if levels is None:
        pitch = np.zeros(count)
    else:
        pitch = clean_pitch(mix_pitch(left, right, levels), np.ones(count, bool))
    beats, bpm = detect_beats(middle, seconds)
    return summary(pitch, beats, bpm, section_energy(middle, seconds))


def analyse(job):
    frames = int((job / "frames").read_text())
    if frames <= 0:
        raise ValueError("invalid frames")
    count = -(-frames // FRAME)
    seconds = frames / RATE
    lead = load(job / "lead.wav", seconds)
    music = load(job / "music.wav", seconds)
    f0 = yin(lead, count)
    heard = audibility(job, count, lead)
    pitch = clean_pitch(f0, heard)
    beats, bpm = detect_beats(music, seconds)
    result = summary(pitch, beats, bpm, section_energy(music + lead, seconds))
    if len(result["pitch"]) != count:
        raise ValueError("frame count mismatch")
    try:
        spread, opening = mouth_shapes(lead, f0, heard)
        if len(spread) == len(opening) == count and np.isfinite(spread).all() and np.isfinite(opening).all():
            # 加 0 把 -0.0 正規化。
            result["spread"] = (np.round(spread, 2) + 0).tolist()
            result["open"] = np.round(opening, 2).tolist()
    except Exception as error:  # 嘴形只是加分，算不出來不能讓整份表演譜失敗
        print(f"mouth shape skipped: {error}", file=sys.stderr)
    return result


def save(result, target):
    # allow_nan=False：出現非有限數值時直接失敗，不寫出無法解析的 JSON。
    text = json.dumps(result, allow_nan=False, separators=(",", ":"))
    temp = target.with_name(target.name + ".tmp")
    try:
        temp.write_text(text, encoding="utf-8")
        os.replace(temp, target)
    except BaseException:
        temp.unlink(missing_ok=True)
        raise


def main():
    args = sys.argv[1:]
    if len(args) == 1 and not args[0].startswith("--"):
        job = Path(args[0])
        return save(analyse(job), job / "vocal.perf")
    options = dict(zip(args[::2], args[1::2]))
    if len(args) % 2 or len(options) * 2 != len(args) or not {"--mix", "--out"} <= set(options) \
            or set(options) - {"--mix", "--rms", "--out"}:
        raise SystemExit("usage: performance.py <job> | --mix <wav> [--rms <rms>] --out <perf>")
    save(analyse_mix(Path(options["--mix"]), options.get("--rms")), Path(options["--out"]))


if __name__ == "__main__":
    main()
