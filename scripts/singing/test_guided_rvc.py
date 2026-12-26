"""使用假 RVC 檢查常駐程序狀態。需要換聲環境套件，不載入權重。"""
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf

import giant_rvc as base
import guided_rvc
import voice_range
from backing_split import detect_dual_conflict
from guided_rvc import GuidedVoice, _estimate_lead


class TestGuidedVoice(unittest.TestCase):
    def setUp(self):
        self.original = object()
        self.pipeline = SimpleNamespace(get_f0=self.original, t_pad=320, window=160)
        self.vc = SimpleNamespace(pipeline=self.pipeline)
        self.audio = np.pad(np.full(100, 140., dtype="f"), 2, mode="reflect")

    def test_flags_and_resident_state(self):
        def convert(sid, path):
            self.assertEqual(path, "guide.wav")
            return self.pipeline.get_f0(None, 104, 0, "rmvpe")

        self.vc.vc_single = convert
        self.audio[42:44] = 0.
        for enabled, target in [(True, 280), (False, 140)]:
            voice = GuidedVoice(self.vc, "guide.wav", 104, self.audio, enabled)
            bins, f0 = voice.vc_single(0, "vocals.wav")
            self.assertIs(self.pipeline.get_f0, self.original)
            np.testing.assert_array_equal(f0 > 0, self.audio > 0)
            self.assertTrue(np.all(f0[f0 > 0] == target))
            self.assertEqual(bins[42], 1)
            self.assertGreater(bins[30], 1)
            self.assertEqual(voice_range.last_info["planned"], enabled)
            self.assertEqual(voice_range.last_info["after"]["p50"], target)

    def test_padding_mirrors_final_pitch(self):
        self.vc.vc_single = lambda sid, path: self.pipeline.get_f0(None, 104, 0, "rmvpe")
        # 校音只改核心區，傳入的補邊已經過期。高於上限的短音在停用時也要夾粗音高。
        core = np.r_[np.linspace(120., 140., 90), np.zeros(4), np.full(6, 800.)]
        stale = np.r_[999., 999., core, 999., 999.]
        for enabled, expected in [(True, np.r_[core[:90] * 2, np.zeros(4), np.full(6, 400.)]), (False, core)]:
            before = stale.copy()
            bins, f0 = GuidedVoice(self.vc, "guide.wav", 104, stale, enabled).vc_single(0, "vocals.wav")
            np.testing.assert_array_equal(stale, before)
            self.assertEqual((len(f0), len(bins)), (104, 104))
            np.testing.assert_array_equal(f0[2:-2], expected)
            np.testing.assert_array_equal(f0[:2], f0[4:2:-1])
            np.testing.assert_array_equal(f0[-2:], f0[-4:-6:-1])
            np.testing.assert_array_equal(bins, voice_range.pitch_bins(f0))
            self.assertEqual(bins[-3], 188 if f0[-3] == 800 else bins[-3])
            self.assertLessEqual(bins.max(), 194)

    def test_wrong_grid_does_not_leak_to_next_job(self):
        def bad(sid, path):
            self.pipeline.get_f0(None, 89, 0, "rmvpe")

        self.vc.vc_single = bad
        with self.assertRaisesRegex(ValueError, "unaligned"):
            GuidedVoice(self.vc, "x", 104, self.audio, False).vc_single(0, "y")
        self.assertIs(self.pipeline.get_f0, self.original)

    def test_chunk_overlap_and_extra_tail_frame(self):
        def fake(x, thred):
            return np.r_[x[::160], 999.]

        signal = np.repeat(np.arange(3601, dtype="f"), 160)
        f0 = _estimate_lead(SimpleNamespace(infer_from_audio=fake), signal)
        np.testing.assert_array_equal(f0, signal[::160])


class TestRegisterInPlace(unittest.TestCase):
    def plan(self, f0, *args):
        with redirect_stdout(StringIO()) as out:
            base.raise_low_phrases(f0, *args)
        return out.getvalue()

    def test_reports_only_real_changes_and_refills_padding(self):
        core = np.linspace(150., 170., 100)
        f0 = np.pad(core, 3, mode="reflect")
        self.assertEqual(self.plan(f0, 3), "DFY:octave\n")
        np.testing.assert_array_equal(f0, np.pad(core * 2, 3, mode="reflect"))
        self.assertTrue(voice_range.last_info["planned"])
        for args in ((3,), (0,), (3, False)):
            f0 = np.pad(np.linspace(250., 300., 100), 3, mode="reflect")
            if args[1:]:
                f0 = np.pad(core, 3, mode="reflect")
            before = f0.copy()
            self.assertEqual(self.plan(f0, *args), "")
            np.testing.assert_array_equal(f0, before)
            self.assertEqual(voice_range.last_info["planned"], not args[1:])

    def test_pitch_that_is_not_finite_fails_instead_of_hanging(self):
        # 合軌模式把 RMVPE 的輸出直接送進來。無限大曾讓折回的迴圈停不下來，常駐程序會卡死。
        for bad in (np.inf, np.nan):
            for args in ((3,), (3, False)):
                f0 = np.pad(np.linspace(250., 300., 100), 3, mode="reflect")
                f0[40] = bad
                before = f0.copy()
                with self.assertRaisesRegex(ValueError, "invalid pitch"):
                    self.plan(f0, *args)
                np.testing.assert_array_equal(f0, before)


class TestSegmentLength(unittest.TestCase):
    def setUp(self):
        base.segment_short.clear()
        self.calls = []
        self.pipeline = SimpleNamespace(vc=self.synthesize, t_pad_tgt=120000, x_pad=3)
        self.pitch = np.zeros((1, 700))
        self.missing = 400

    def synthesize(self, *args):
        self.calls.append(args)
        return np.arange(1, 700 * 400 - self.missing + 1, dtype="f")

    def run_segment(self):
        return self.pipeline.vc("hubert", "net", 0, "audio", self.pitch, self.pitch, "times", "index")

    def test_short_segment_is_padded_to_pitch_frames(self):
        base.align_segments(self.pipeline)
        for self.missing in (400, 800, 0):
            out = self.run_segment()
            self.assertEqual(len(out), 700 * 400)
            np.testing.assert_array_equal(out[:len(out) - self.missing], self.synthesize())
            self.assertFalse(out[len(out) - self.missing:].any())
        self.assertEqual(base.segment_short, [400, 800, 0])
        self.assertEqual(self.calls[0][3:], ("audio", self.pitch, self.pitch, "times", "index"))

    def test_longer_or_invalid_output(self):
        base.align_segments(self.pipeline)
        self.missing = -400
        self.assertEqual(len(self.run_segment()), 701 * 400)
        for bad in (np.nan, np.inf):
            self.pipeline.vc = lambda *args: np.r_[np.zeros(10, dtype="f"), bad]
            base.align_segments(self.pipeline)
            with self.assertRaisesRegex(ValueError, "invalid RVC output"):
                self.run_segment()


class TestOutputLength(unittest.TestCase):
    def test_rejects_output_that_drifts_from_source(self):
        wave = np.zeros((base.RATE, 2), dtype="f")
        soxr = SimpleNamespace(resample=lambda x, src, dst: x)
        for drift in (-.03, .03):
            samples = np.zeros(int(base.RATE * (1 + drift)), dtype="int16")
            base.segment_short.append(400)
            with TemporaryDirectory() as folder, patch.dict("sys.modules", {"soxr": soxr}), \
                    patch.object(base.sf, "read", return_value=(wave, 44100)), \
                    patch.object(base.sf, "write") as write, patch.object(base.torch, "manual_seed"), \
                    patch.object(base, "activity", return_value=np.ones(100)), \
                    patch.object(base.random, "seed"), patch.object(np.random, "seed"):
                (Path(folder) / "frames").write_text(str(base.RATE))
                voice = SimpleNamespace(vc_single=lambda *args: (None, (base.RATE, samples)))
                # 補齊後的誤差不到一幀，再多就是分段沒有對齊。
                with self.assertRaisesRegex(ValueError, "RVC conversion failed"):
                    base.convert({"rvcIndex": ""}, Path(folder), voice, None)
                write.assert_not_called()
            self.assertEqual(base.segment_short, [])


class TestResumeSplit(unittest.TestCase):
    def test_split_skips_frames_taken_over_by_second_lead(self):
        # 第二組主唱的 choice 是 0～1 的 float32 漸變權重，不是布林遮罩。
        n, pad = 800, 2
        primary = np.full(n, 100., dtype="f")
        current = primary.copy()
        current[200:600] = 270.
        tone = np.sin(2 * np.pi * 440 * np.arange(n * 441) / 44100).astype("f")
        lead = np.repeat(tone[:, None] * .1, 2, axis=1)
        backing = lead * .1
        backing[200 * 441:600 * 441] = lead[200 * 441:600 * 441] * 1.5
        ramp = np.zeros(n, dtype="f")
        ramp[350:450] = 1.
        ramp[345:350] = np.linspace(.01, .9, 5)
        ramp[450:455] = np.linspace(.9, .01, 5)
        conflict = detect_dual_conflict(primary, current, lead, backing)
        self.assertTrue(conflict[220:580].all())
        for choice in (ramp, ramp > 0):
            with self.subTest(dtype=choice.dtype), TemporaryDirectory() as folder:
                job = Path(folder)
                np.savez(job / "duet-plan.npz", allowed=np.ones(n, bool), frames=n + 2 * pad,
                         f0=np.pad(current, pad, mode="reflect"), primary=primary,
                         choir=np.zeros(n, bool))
                for name, wave in (("vocals", lead), ("duet-lead", lead), ("lead", lead), ("backing", backing)):
                    sf.write(job / f"{name}.wav", wave, 44100, subtype="FLOAT")
                with patch.object(guided_rvc, "_audio", return_value=np.zeros(n * 160, "f")), \
                        patch.object(guided_rvc, "_estimate_lead", return_value=current.copy()), \
                        patch.object(guided_rvc.duet, "select_voice",
                                     side_effect=lambda pitch, *args: (pitch.copy(), choice)):
                    path, _, _ = guided_rvc._resume(job, self.pipeline(), None)
                self.assertEqual(path, job / "split-lead.wav")
                mask = np.load(job / "split-mask.npy")
                taken = choice > 0
                self.assertFalse(mask[taken].any())
                self.assertTrue(mask[220:345].all())
                self.assertTrue(mask[455:580].all())
                np.testing.assert_array_equal(mask, conflict & ~taken)

    def pipeline(self):
        return SimpleNamespace(t_pad=320, window=160)


if __name__ == "__main__":
    unittest.main()
