"""使用假 RVC 檢查常駐程序狀態。需要換聲環境套件，不載入權重。"""
from types import SimpleNamespace
import unittest

import numpy as np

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


if __name__ == "__main__":
    unittest.main()
