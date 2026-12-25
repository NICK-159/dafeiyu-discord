"""以合成分軌核對表演譜，不讀曲庫、模型或設定檔。"""
import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf
from scipy.signal import lfilter

if __package__:
    from . import performance
else:
    import performance

RATE = 44100


def clicks(seconds, bpm, first=.37, seed=1):
    """短噪音脈衝當鼓點，回傳（波形, 拍點毫秒）。"""
    rng = np.random.default_rng(seed)
    audio = np.zeros(int(seconds * RATE), "f")
    times = np.arange(first, seconds - .1, 60 / bpm)
    decay = np.exp(-np.arange(2000) / 300)
    for start in (times * RATE).astype(int):
        size = min(2000, len(audio) - start)
        audio[start:start + size] += (.5 * decay[:size] * rng.standard_normal(size)).astype("f")
    return audio, times * 1000


def tone(frequency, level=.2):
    """frequency 為每個取樣的頻率陣列。"""
    return (level * np.sin(2 * np.pi * np.cumsum(frequency) / RATE)).astype("f")


def midi(frequency):
    return 69 + 12 * np.log2(frequency / 440)


def make_job(folder, seconds, lead=None, music=None, levels=None, frames=None):
    job = Path(folder)
    n = int(seconds * RATE)
    silent = np.zeros(n, "f")
    for name, audio in (("lead", lead), ("music", music)):
        audio = silent if audio is None else audio
        sf.write(job / (name + ".wav"), np.stack([audio, audio], axis=1), RATE, subtype="FLOAT")
    (job / "frames").write_text(str(int(seconds * 48000) if frames is None else frames))
    if levels is not None:
        np.asarray(levels, "<f4").tofile(job / "vocal.rms")
    return job


def analyse(seconds, **stems):
    with TemporaryDirectory() as folder:
        return performance.analyse(make_job(folder, seconds, **stems))


class PerformanceTests(unittest.TestCase):
    def check_shape(self, result, frames):
        count = -(-frames // 2400)
        self.assertEqual(result["version"], 1)
        self.assertEqual((result["frameMs"], result["energyMs"]), (50, 500))
        self.assertEqual(len(result["pitch"]), count)
        self.assertEqual(len(result["energy"]), -(-frames // 24000))
        values = result["pitch"] + result["energy"] + result["beats"] + \
            [result["pitchLow"], result["pitchHigh"], result["bpm"]]
        self.assertTrue(np.all(np.isfinite(values)))
        self.assertTrue(all(0 <= e <= 1 for e in result["energy"]))
        beats = result["beats"]
        self.assertTrue(all(isinstance(b, int) for b in beats))
        self.assertTrue(all(a < b for a, b in zip(beats, beats[1:])))
        self.assertTrue(all(0 <= b < frames / 48 for b in beats))
        json.dumps(result, allow_nan=False)

    def check_beats(self, bpm, seconds=30):
        music, expected = clicks(seconds, bpm)
        result = analyse(seconds, music=music)
        self.check_shape(result, seconds * 48000)
        self.assertAlmostEqual(result["bpm"], bpm, delta=2)
        beats = np.array(result["beats"])
        self.assertGreaterEqual(len(beats), .9 * len(expected))
        error = np.abs(beats[:, None] - expected[None]).min(axis=1)
        self.assertLess(error.max(), 50)
        # 每個實際鼓點附近也都要有拍點，不能只追到一半。
        missed = np.abs(expected[:, None] - beats[None]).min(axis=1) > 50
        self.assertLessEqual(missed.sum(), 2)

    def test_slow_beats(self):
        self.check_beats(72)

    def test_fast_beats(self):
        self.check_beats(160)

    def test_beats_survive_quiet_intro_and_lead(self):
        music, expected = clicks(40, 128, first=6.2)
        lead = tone(np.full(40 * RATE, 330.))
        result = analyse(40, music=music, lead=lead)
        beats = np.array(result["beats"])
        self.assertAlmostEqual(result["bpm"], 128, delta=2)
        self.assertGreater(beats[0], 6000)
        self.assertLess(np.abs(beats[:, None] - expected[None]).min(axis=1).max(), 50)

    def test_steady_pitch(self):
        for frequency in (110., 440., 880.):
            result = analyse(4, lead=tone(np.full(4 * RATE, frequency)))
            self.check_shape(result, 4 * 48000)
            pitch = np.array(result["pitch"])
            self.assertTrue(np.all(pitch[2:-2] > 0))
            self.assertLess(np.abs(pitch[2:-2] - midi(frequency)).max(), .5)
            self.assertAlmostEqual(result["pitchLow"], midi(frequency), delta=.5)
            self.assertAlmostEqual(result["pitchHigh"], midi(frequency), delta=.5)

    def test_glide_and_harmonics(self):
        seconds = 6
        frequency = 220 * 2 ** (np.arange(seconds * RATE) / (seconds * RATE))
        lead = tone(frequency) + tone(2 * frequency, .12) + tone(3 * frequency, .05)
        result = analyse(seconds, lead=lead)
        pitch = np.array(result["pitch"])
        centre = ((np.arange(len(pitch)) + .5) * RATE / 20).astype(int)
        self.assertLess(np.abs(pitch - midi(frequency[centre]))[2:-2].max(), .5)
        self.assertLess(result["pitchLow"], result["pitchHigh"])
        self.assertAlmostEqual(result["pitchHigh"] - result["pitchLow"], 12 * .8, delta=.6)

    def test_pitch_only_where_converted_vocal_is_audible(self):
        lead = tone(np.full(4 * RATE, 330.))
        levels = np.full(80, .1)
        levels[20:40] = .001
        with TemporaryDirectory() as folder:
            result = performance.analyse(make_job(folder, 4, lead=lead, levels=levels))
        pitch = np.array(result["pitch"])
        self.assertFalse(pitch[20:40].any())
        self.assertTrue(np.all(pitch[3:19] > 0) and np.all(pitch[42:77] > 0))
        # 沒有 vocal.rms 或長度不符時，改看主唱自身的能量。
        lead[RATE:2 * RATE] = 0
        for levels in (None, np.full(7, .1)):
            with TemporaryDirectory() as folder:
                pitch = np.array(performance.analyse(make_job(folder, 4, lead=lead, levels=levels))["pitch"])
            self.assertFalse(pitch[21:39].any())
            self.assertTrue(np.all(pitch[42:77] > 0))

    def test_octave_jumps_and_single_frame_spikes_are_removed(self):
        f0 = np.full(60, 220.)
        f0[20:23] = 440   # 短暫跳高八度
        f0[40] = 300      # 單格跳點
        f0[50] = 0        # 單格漏音
        pitch = performance.clean_pitch(f0, np.ones(60, bool))
        self.assertTrue(np.all(np.abs(pitch - midi(220)) < .11))
        # 真正換到高八度並持續時要保留。
        f0 = np.r_[np.full(30, 220.), np.full(30, 440.)]
        pitch = performance.clean_pitch(f0, np.ones(60, bool))
        self.assertAlmostEqual(pitch[5], midi(220), delta=.1)
        self.assertAlmostEqual(pitch[55], midi(440), delta=.1)

    def test_silence_and_noise_have_no_beats(self):
        rng = np.random.default_rng(3)
        n = 30 * RATE
        gate = np.resize(np.repeat(rng.random(2000) ** 3, rng.integers(600, 6000, 2000)), n)
        cases = {
            "silence": None,
            "white": (.1 * rng.standard_normal(n)).astype("f"),
            "bursts": (.3 * gate * rng.standard_normal(n)).astype("f"),
            "tone": tone(np.full(n, 220.)),
        }
        for name, audio in cases.items():
            with self.subTest(name):
                result = analyse(30, music=audio, lead=audio if name != "tone" else None)
                self.check_shape(result, 30 * 48000)
                self.assertEqual(result["beats"], [])
                self.assertEqual(result["bpm"], 0)
        silent = analyse(30)
        self.assertFalse(any(silent["pitch"]))
        self.assertEqual((silent["pitchLow"], silent["pitchHigh"]), (0, 0))
        self.assertFalse(any(silent["energy"]))

    def test_frame_count_follows_frames_file(self):
        # 分軌不足一秒時會補到一秒，格數仍以原曲取樣數為準。
        for frames, seconds in ((1, 1), (2400, 1), (2401, 1), (30000, 1), (48000 * 3 + 7, 3.1)):
            with TemporaryDirectory() as folder:
                lead = tone(np.full(int(seconds * RATE), 300.))
                result = performance.analyse(make_job(folder, seconds, lead=lead, frames=frames))
            self.check_shape(result, frames)

    def test_energy_separates_verse_and_chorus(self):
        rng = np.random.default_rng(5)
        n = 60 * RATE
        music = (.02 * rng.standard_normal(n)).astype("f")
        music[30 * RATE:] *= 8
        energy = analyse(60, music=music)["energy"]
        self.assertEqual(len(energy), 120)
        self.assertLess(max(energy[4:50]), .25)
        self.assertGreater(min(energy[70:116]), .85)

    def test_command_writes_whole_file_or_nothing(self):
        script = str(Path(performance.__file__).resolve())
        with TemporaryDirectory() as folder:
            music, _ = clicks(12, 100)
            job = make_job(folder, 12, music=music)
            done = subprocess.run([sys.executable, script, str(job)], capture_output=True)
            self.assertEqual(done.returncode, 0, done.stderr.decode(errors="replace"))
            self.check_shape(json.loads((job / "vocal.perf").read_text(encoding="utf-8")), 12 * 48000)
            self.assertFalse((job / "vocal.perf.tmp").exists())
        for broken in ("lead.wav", "frames"):
            with TemporaryDirectory() as folder:
                job = make_job(folder, 2)
                (job / broken).write_text("x")
                done = subprocess.run([sys.executable, script, str(job)], capture_output=True)
                self.assertNotEqual(done.returncode, 0)
                self.assertEqual([p.name for p in job.glob("vocal.perf*")], [])


# 合成用的共振峰刻意不同於分析端的範本（取經典量測值，a i u e o）。
VOWELS = {"a": (730, 1090, 2440), "i": (270, 2290, 3010), "u": (300, 870, 2240),
          "e": (530, 1840, 2480), "o": (570, 840, 2410)}


def sing(vowel, pitch, seconds, scale=1.):
    """脈衝列通過串接的二階共振器。"""
    n = int(seconds * RATE)
    vibrato = 1 + .012 * np.sin(2 * np.pi * 5.5 * np.arange(n) / RATE)
    phase = np.cumsum(pitch * vibrato) / RATE
    audio = np.diff(np.floor(phase), prepend=0.)
    audio = lfilter([1.], [1., -.97], audio)  # 聲帶脈衝的高頻衰減
    for centre, width in zip(VOWELS[vowel], (80, 100, 150)):
        radius = np.exp(-np.pi * width / RATE)
        audio = lfilter([1.], [1., -2 * radius * np.cos(2 * np.pi * centre * scale / RATE), radius ** 2], audio)
    audio = np.diff(audio, prepend=0.)
    return (.3 * audio / np.abs(audio).max()).astype("f")


class MouthTests(unittest.TestCase):
    def shapes(self, pitch, scale=1.):
        lead = np.concatenate([sing(v, pitch, 1, scale) for v in VOWELS])
        result = analyse(len(VOWELS), lead=lead)
        self.assertEqual(len(result["spread"]), len(result["pitch"]))
        self.assertEqual(len(result["open"]), len(result["pitch"]))
        # 每個母音只看中段，避開交界。
        return tuple({v: float(np.median(result[key][i * 20 + 4:i * 20 + 16])) for i, v in enumerate(VOWELS)}
                     for key in ("spread", "open"))

    def test_vowel_order_across_pitches(self):
        for pitch in (150, 220, 300, 400, 500):
            for scale in (.9, 1.15):
                with self.subTest(pitch=pitch, scale=scale):
                    spread, opening = self.shapes(pitch, scale)
                    self.assertEqual(max(spread, key=spread.get), "i", spread)
                    self.assertGreater(spread["e"], spread["a"], spread)
                    self.assertGreater(spread["a"], min(spread["u"], spread["o"]), spread)
                    self.assertGreater(spread["i"], .3, spread)
                    # 約 500 Hz 時基頻已高過 う 的第一共振峰，物理上分不清，只要求 お 仍是收圓的。
                    self.assertLess(spread["u" if pitch < 500 else "o"], -.2, spread)
                    # 500 Hz 的基頻正落在 お 的第一共振峰上，大開只要求 あ 明顯大於 い。
                    if pitch < 500:
                        self.assertEqual(max(opening, key=opening.get), "a", opening)
                    self.assertGreater(opening["a"], opening["i"] + .2, opening)
                    self.assertLess(max(opening["i"], opening["u"]), min(opening["e"], opening["o"]), opening)

    def test_very_high_notes_fall_back_to_neutral(self):
        spread, opening = self.shapes(850)
        self.assertLess(max(map(abs, spread.values())), .1)
        self.assertLess(max(abs(v - .5) for v in opening.values()), .05)

    def test_silence_and_noise_stay_neutral(self):
        rng = np.random.default_rng(7)
        lead = np.concatenate([np.zeros(2 * RATE, "f"), (.2 * rng.standard_normal(2 * RATE)).astype("f")])
        result = analyse(4, lead=lead)
        self.assertLess(np.count_nonzero(result["spread"]), 4)
        self.assertLess(np.count_nonzero(np.array(result["open"]) != .5), 4)

    def test_inaudible_converted_vocal_has_no_shape(self):
        levels = np.full(40, .1)
        levels[20:] = .001
        with TemporaryDirectory() as folder:
            result = performance.analyse(make_job(folder, 2, lead=sing("i", 220, 2), levels=levels))
        self.assertGreater(min(result["spread"][2:18]), .3)
        self.assertFalse(any(result["spread"][20:]))
        self.assertEqual(set(result["open"][20:]), {.5})

    def test_failure_only_drops_mouth_fields(self):
        with patch.object(performance, "mouth_shapes", side_effect=RuntimeError("boom")):
            result = analyse(2, lead=sing("a", 220, 2))
        self.assertNotIn("spread", result)
        self.assertNotIn("open", result)
        self.assertTrue(any(result["pitch"]))


def make_mix(folder, seconds, bpm=None, melody=None, chords=True, frames=None):
    """48 kHz 雙聲道 16-bit 成品：鼓點與旋律置中，和弦偏向兩側。回傳（路徑, 拍點毫秒）。"""
    n = int(seconds * RATE)
    t = np.arange(n) / RATE
    drums, expected = clicks(seconds, bpm) if bpm else (np.zeros(n, "f"), np.array([]))
    side = sum(.04 * np.sin(2 * np.pi * f * t) for f in (130.8, 164.8, 196.)).astype("f") if chords else 0
    voice = np.zeros(n, "f")
    if melody is not None:
        voice = sum(tone(melody * h, .25 / h) for h in (1, 2, 3))
    left, right = .5 * drums + voice + side, .5 * drums + voice - side
    stereo = np.stack([left, right], axis=1)
    stereo = np.stack([np.interp(np.arange(int(n * 48000 / RATE)) * (RATE / 48000), np.arange(n), c)
                       for c in stereo.T], axis=1)
    if frames is not None:
        stereo = stereo[:frames]
    path = Path(folder) / "mix.wav"
    sf.write(path, stereo, 48000, subtype="PCM_16")
    return path, expected


class MixTests(unittest.TestCase):
    check_shape = PerformanceTests.check_shape

    def test_mix_beats_and_energy(self):
        for bpm in (84, 150):
            with self.subTest(bpm), TemporaryDirectory() as folder:
                mix, expected = make_mix(folder, 30, bpm, melody=np.full(30 * RATE, 392.))
                result = performance.analyse_mix(mix)
            self.check_shape(result, 30 * 48000)
            self.assertNotIn("spread", result)
            self.assertNotIn("open", result)
            self.assertAlmostEqual(result["bpm"], bpm, delta=2)
            beats = np.array(result["beats"])
            self.assertGreaterEqual(len(beats), .9 * len(expected))
            self.assertLess(np.abs(beats[:, None] - expected[None]).min(axis=1).max(), 50)

    def test_mix_pitch_needs_vocal_levels(self):
        seconds = 8
        melody = np.repeat([330., 392., 440., 523.], 2 * RATE)
        levels = np.full(seconds * 20, .1, "<f4")
        levels[60:100] = 0   # 這段在成品裡仍有旋律，但標示為沒有人聲
        with TemporaryDirectory() as folder:
            mix, _ = make_mix(folder, seconds, 120, melody=melody)
            rms = Path(folder) / "mix.wav.rms"
            levels.tofile(rms)
            without = performance.analyse_mix(mix)
            result = performance.analyse_mix(mix, rms)
            np.full(7, .1, "<f4").tofile(rms)
            mismatched = performance.analyse_mix(mix, rms)
        for silent in (without, mismatched):
            self.assertFalse(any(silent["pitch"]))
            self.assertEqual((silent["pitchLow"], silent["pitchHigh"]), (0, 0))
            self.assertEqual(silent["beats"], result["beats"])
        self.check_shape(result, seconds * 48000)
        pitch = np.array(result["pitch"])
        self.assertFalse(pitch[60:100].any())
        centre = ((np.arange(len(pitch)) + .5) * RATE / 20).astype(int)
        voiced = pitch > 0
        self.assertGreater(voiced[:60].mean(), .8)
        self.assertGreater(voiced[100:].mean(), .8)
        self.assertLess(np.abs(pitch - midi(melody[centre]))[voiced].max(), .5)

    def test_mix_without_centred_voice_gives_no_pitch(self):
        # 只有偏向兩側的和弦與鼓點時，不能把伴奏當成主唱。
        with TemporaryDirectory() as folder:
            mix, _ = make_mix(folder, 10, 120)
            rms = Path(folder) / "mix.wav.rms"
            np.full(200, .1, "<f4").tofile(rms)
            result = performance.analyse_mix(mix, rms)
        self.assertLess(np.count_nonzero(result["pitch"]), 10)

    def test_mix_frame_count(self):
        for frames in (1, 2401, 48000 * 2 + 7):
            with TemporaryDirectory() as folder:
                mix, _ = make_mix(folder, 3, melody=np.full(3 * RATE, 300.), frames=frames)
                rms = Path(folder) / "mix.wav.rms"
                np.full(-(-frames // 2400), .1, "<f4").tofile(rms)
                self.check_shape(performance.analyse_mix(mix, rms), frames)

    def test_mix_command(self):
        script = str(Path(performance.__file__).resolve())

        def run(*args):
            return subprocess.run([sys.executable, script, *map(str, args)], capture_output=True)

        with TemporaryDirectory() as folder:
            folder = Path(folder)
            mix, _ = make_mix(folder, 12, 100, melody=np.full(12 * RATE, 392.))
            rms, out = folder / "mix.wav.rms", folder / "out" / "song.perf"
            out.parent.mkdir()
            np.full(240, .1, "<f4").tofile(rms)
            done = run("--mix", mix, "--rms", rms, "--out", out)
            self.assertEqual(done.returncode, 0, done.stderr.decode(errors="replace"))
            result = json.loads(out.read_text(encoding="utf-8"))
            self.check_shape(result, 12 * 48000)
            self.assertTrue(any(result["pitch"]) and result["beats"])
            self.assertEqual(run("--out", out, "--mix", mix).returncode, 0)
            self.assertFalse(any(json.loads(out.read_text(encoding="utf-8"))["pitch"]))
            self.assertEqual([p.name for p in out.parent.iterdir()], ["song.perf"])
            out.unlink()
            (folder / "broken.wav").write_text("x")
            for args in (("--mix", folder / "broken.wav", "--out", out), ("--mix", folder / "missing.wav", "--out", out),
                         ("--mix", mix), ("--out", out), ("--mix", mix, "--out", out, "--bogus", "1"),
                         ("--mix", mix, "--out"), (mix, out), ()):
                self.assertNotEqual(run(*args).returncode, 0, args)
                self.assertEqual(list(out.parent.iterdir()), [], args)
            self.assertNotEqual(run("--mix", mix, "--out", folder / "nowhere" / "song.perf").returncode, 0)
            self.assertFalse((folder / "nowhere").exists())


if __name__ == "__main__":
    unittest.main()
