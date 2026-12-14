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
        audio, lead, _ = example()
        f, weight = guide_pitch(mix, np.full(320, 360.), audio, lead, lead * .1)
        self.assertTrue(np.all(f[20:-20] == 360))
        self.assertGreater(weight[160], .95)

    def test_weak_lead_keeps_content_but_still_guides_pitch(self):
        audio, lead, _ = example()
        mix = np.full(320, 180.)
        f, weight = guide_pitch(mix, np.full(320, 360.), audio, lead * .1, lead * .9)
        self.assertEqual(f[160], 360)
        self.assertLess(weight[160], .01)

    def test_pitch_dropout_keeps_combined_content(self):
        mix = np.full(320, 180.)
        primary = np.full(320, 360.)
        primary[120:170] = 0
        f, weight = guide_pitch(mix, primary, *example())
        self.assertEqual(f[145], 360)
        self.assertLess(weight[145], .01)
        # 合軌比單獨主唱大約強 4.08 dB，應保留部分合軌。
        self.assertAlmostEqual(weight[80], (8 - 20 * np.log10(1.6)) / 5, places=4)

    def test_backing_only_bridge_between_similar_notes(self):
        mix = np.full(320, 350.)
        primary = mix.copy()
        mix[120:140] = 520
        primary[120:140] = 0
        before = mix.copy()
        audio, lead, backing = example(frequency=350)
        lead[120 * 441:140 * 441] *= .05
        f, weight = guide_pitch(mix, primary, audio, lead, backing)
        np.testing.assert_array_equal(mix, before)
        np.testing.assert_array_equal(f, primary)
        self.assertGreater(weight[130], .95)
        self.assertLess(weight[105], .01)
        self.assertLess(weight[155], .01)

    def test_independent_backing_response_is_preserved(self):
        mix = np.full(320, 350.)
        primary = mix.copy()
        mix[120:140] = 520
        primary[120:140] = 0
        for quiet in (slice(0, 120 * 441), slice(140 * 441, None)):
            audio, lead, backing = example(frequency=350)
            lead[120 * 441:140 * 441] *= .05
            backing[quiet] *= .05
            f, weight = guide_pitch(mix, primary, audio, lead, backing)
            np.testing.assert_array_equal(f, mix)
            self.assertFalse(weight.any())

    def test_preserve_solo_and_ambiguous_high_notes(self):
        for start, stop, voiced, weak in [(120, 140, True, True), (120, 140, False, False),
                                         (90, 160, False, True), (0, 20, False, True)]:
            with self.subTest(start=start, stop=stop, voiced=voiced, weak=weak):
                mix = np.full(320, 350.)
                mix[start:stop] = 520
                primary = mix.copy()
                if not voiced:
                    primary[start:stop] = 0
                audio, lead, backing = example(frequency=350)
                if weak:
                    lead[start * 441:stop * 441] *= .05
                f, weight = guide_pitch(mix, primary, audio, lead, backing)
                np.testing.assert_array_equal(f, mix)
                self.assertFalse(weight.any())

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
