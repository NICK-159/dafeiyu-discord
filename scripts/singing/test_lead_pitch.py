"""合成訊號測試，不讀任何曲庫、模型或設定檔。"""
import unittest

import numpy as np

if __package__:
    from .lead_pitch import guide_pitch
else:
    from lead_pitch import guide_pitch


def example(n=320, frequency=360, wide=False):
    def wave(rate):
        t = 2 * np.pi * frequency * np.arange(n * (rate // 100)) / rate
        return (.2 * np.sin(t) + .07 * np.sin(2 * t)).astype("f")

    lead = np.repeat(wave(44100)[:, None], 2, axis=1)
    backing = lead * [1.4, .2] if wide else lead * .6
    return wave(16000), lead, backing


class LeadPitchTests(unittest.TestCase):
    def test_unvoiced_and_short_error(self):
        mix = np.full(320, 360.)
        mix[30:36] = 180
        mix[55:75] = 0
        before = mix.copy()
        f, weight = guide_pitch(mix, np.full(320, 360.), *example())
        np.testing.assert_array_equal(mix, before)
        np.testing.assert_array_equal(f == 0, mix == 0)
        self.assertTrue(np.all(f[30:36] == 360))
        self.assertFalse(weight.any())

    def test_sustained_octave(self):
        mix = np.full(320, 180.)
        f, weight = guide_pitch(mix, np.full(320, 360.), *example())
        self.assertTrue(np.all(f[20:-20] == 360))
        self.assertGreater(weight[160], .95)

    def test_large_choir_stays_combined(self):
        mix = np.full(320, 180.)
        f, weight = guide_pitch(mix, np.full(320, 360.), *example(wide=True))
        np.testing.assert_array_equal(f, mix)
        self.assertFalse(weight.any())

    def test_short_wide_echo_does_not_hide_solo(self):
        mix = np.full(320, 360.)
        mix[120:178] = 180
        audio, lead, backing = example()
        backing[165 * 441:210 * 441, 1] = 0
        f, _ = guide_pitch(mix, np.full(320, 360.), audio, lead, backing)
        self.assertEqual(f[150], 360)

    def test_real_lower_harmonics_reject_false_high_pitch(self):
        mix = np.full(320, 180.)
        f, _ = guide_pitch(mix, np.full(320, 360.), *example(frequency=180))
        np.testing.assert_array_equal(f, mix)

    def test_upper_harmonics_continue_across_estimator_change(self):
        mix = np.full(320, 180.)
        primary = mix.copy()
        primary[:30] = 360
        f, _ = guide_pitch(mix, primary, *example())
        self.assertEqual(f[170], 360)
        g, _ = guide_pitch(mix, mix, *example())
        np.testing.assert_array_equal(g, mix)

    def test_one_frame_and_silence_are_not_new_notes(self):
        primary = np.full(320, 180.)
        primary[110] = 360
        mix = np.full(320, 180.)
        f, _ = guide_pitch(mix, primary, *example())
        np.testing.assert_array_equal(f, mix)
        silence = np.zeros(320)
        f, _ = guide_pitch(silence, primary, *example())
        np.testing.assert_array_equal(f, silence)


if __name__ == "__main__":
    unittest.main()
