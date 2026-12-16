"""以假換聲器和合成波形核對並行混音，不載入模型。"""
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
from scipy.ndimage import gaussian_filter1d

import giant_rvc as rvc


class MixGainTests(unittest.TestCase):
    def run_mix(self, read, gate, convert, n):
        # 使用已對齊的合成分軌，專測增益與並行行為。
        soxr = SimpleNamespace(resample=lambda x, src, dst: x)
        with TemporaryDirectory() as folder, patch.dict("sys.modules", {"soxr": soxr}), \
                patch.object(rvc.sf, "read", read), patch.object(rvc.sf, "write") as write, \
                patch.object(rvc, "activity", return_value=gate), patch.object(rvc.torch, "manual_seed"), \
                patch.object(rvc.random, "seed"), patch.object(np.random, "seed"):
            job = Path(folder)
            (job / "frames").write_text(str(n))
            try:
                rvc.convert({"rvcIndex": ""}, job, SimpleNamespace(vc_single=convert), None)
            except Exception:
                write.assert_not_called()
                raise
            write.assert_called_once()
            return write.call_args.args[1]

    def test_parallel_mix_matches_whole_song_interpolation(self):
        n = 10 * rvc.RATE + 4123
        t = np.arange(n, dtype="f")
        lead = np.stack([.1 * np.sin(t / 24), .1 * np.cos(t / 28)], axis=1)
        backing = lead * (.04 + .035 * np.sin(t[:, None] / 12000))
        vocals = lead + backing
        vocals[10000:33000] = 0
        stems = dict(lead=lead, backing=backing, vocals=vocals, music=lead * .5)
        gate = np.linspace(.1, .9, (n + 479) // 480, dtype="f")
        samples = (12000 * np.sin(t / 21)).astype("int16")
        reading, converting = Event(), Event()

        def read(path, dtype):
            if path.stem == "lead":
                reading.set()
                self.assertTrue(converting.wait(5))
            return stems[path.stem], 44100

        def convert(*args):
            converting.set()
            self.assertTrue(reading.wait(5))
            self.assertEqual(args[3:], ("rmvpe", "", .12, 0, .25, .33))
            return None, (rvc.RATE, samples)

        actual = self.run_mix(read, gate, convert, n)
        # 原本的串行公式。尾端不足一幀，並跨越十秒插值邊界。
        rel = 20 * np.log10((rvc.rms(backing, 480) + 1e-7) / (np.percentile(rvc.rms(lead, 480), 90) + 1e-7))
        support = gaussian_filter1d(np.clip((rel + 31) / 10, 0, 1), 3)
        ref = np.std(vocals.mean(1))
        mask = gaussian_filter1d(np.clip((rvc.rms(vocals, 480) / (.012 * ref) - .5) / 1.5, 0, 1), 1.5)
        gain = np.maximum(gate, support) * mask
        y = samples.astype("f") / 32768
        y *= np.interp(np.arange(n) / 480, np.arange(len(gain)), gain).astype("f")
        y *= min(10., ref / np.std(y))
        expected = stems["music"] * .75 + .85 * y[:, None]
        fade = np.linspace(0, 1, 1200, dtype="f")[:, None]
        expected[:1200] *= fade
        expected[-1200:] *= fade[::-1]
        np.testing.assert_array_equal(actual, expected)

    def test_short_clip_preserves_original_frames_and_limits_fade(self):
        wave = np.full((rvc.RATE, 2), .1, dtype="f")
        samples = np.zeros(rvc.RATE, dtype="int16")
        for frames in (1, 480, rvc.RATE // 2):
            with self.subTest(frames=frames):
                mix = self.run_mix(lambda path, dtype: (wave, 44100), np.ones(100),
                                   lambda *args: (None, (rvc.RATE, samples)), frames)
                self.assertEqual(mix.shape, (frames, 2))
                self.assertGreater(np.max(mix), 0.)

    def test_releases_idle_cuda_memory_before_conversion_only_when_initialized(self):
        n = rvc.RATE
        wave = np.full((n, 2), .1, dtype="f")
        samples = np.full(n, 100, dtype="int16")
        for initialized in (False, True):
            with self.subTest(initialized=initialized), \
                    patch.object(rvc.torch.cuda, "is_initialized", return_value=initialized), \
                    patch.object(rvc.torch.cuda, "empty_cache") as empty_cache:
                def convert(*args):
                    self.assertEqual(empty_cache.call_count, int(initialized))
                    return None, (rvc.RATE, samples)

                self.run_mix(lambda path, dtype: (wave, 44100), np.ones(100), convert, n)
                self.assertEqual(empty_cache.call_count, int(initialized))

    def test_background_failure_propagates_before_mix(self):
        wave = np.zeros((rvc.RATE, 2), dtype="f")

        def read(path, dtype):
            if path.stem == "lead":
                raise OSError("lead unavailable")
            return wave, 44100

        def convert(*args):
            return None, (rvc.RATE, np.zeros(len(wave), dtype="int16"))

        with self.assertRaisesRegex(OSError, "lead unavailable"):
            self.run_mix(read, np.ones(100), convert, len(wave))

    def test_conversion_failure_does_not_write_mix(self):
        wave = np.zeros((rvc.RATE, 2), dtype="f")
        with self.assertRaisesRegex(ValueError, "RVC conversion failed"):
            self.run_mix(lambda path, dtype: (wave, 44100), np.ones(100),
                         lambda *args: (None, (rvc.RATE, None)), len(wave))


if __name__ == "__main__":
    unittest.main()
