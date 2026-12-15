"""離線測試，使用人造曲線和波形。"""
import unittest

from duet_response import candidates, select_voice, smooth_register, content_weight
import numpy as np


class DoubleVoiceTests(unittest.TestCase):
    def test_short_overlap_does_not_change_the_register(self):
        cur = np.full(2500, 306.)
        alt = cur.copy()
        alt[950:1040] = 612
        out, amount = select_voice(cur, alt, np.ones(2500, bool))
        np.testing.assert_array_equal(cur, out)
        self.assertFalse(amount.any())

    def test_long_melody_keeps_independent_answer_and_pause(self):
        cur = np.full(2500, 306.)
        alt = np.full(2500, 612.)
        alt[1030:1080] = 0
        cur[1030:1080] = 420
        cur[1810:1819] = alt[1810:1819] = 0
        original = cur.copy()
        out, amount = select_voice(cur, alt, np.ones(len(cur), bool))
        np.testing.assert_array_equal(cur, original)
        self.assertEqual(out[1050], 420)
        self.assertLess(amount[1050], .01)
        self.assertTrue(np.all(out[1810:1819] == 0))
        self.assertEqual(out[1510], 612)

    def test_choir_and_quiet_sections_are_excluded(self):
        pitch = np.full(1200, 324.)
        lead = np.full((len(pitch)*441,2), .2, dtype='f')
        backing = lead * [1.,.1]
        choir = np.ones(len(pitch),bool)
        self.assertFalse(candidates(pitch, pitch*2, lead, backing, choir, pitch).any())
        self.assertFalse(candidates(pitch, pitch*2, lead, backing*0, ~choir, pitch).any())
        self.assertTrue(candidates(pitch, pitch*2, lead, backing, ~choir, pitch).any())

    def _plan(self, mixed, primary, corrected):
        lead = np.full((len(mixed) * 441, 2), .2, dtype="f")
        backing = lead * np.array([1., .1], dtype="f")
        choir = np.zeros(len(mixed), bool)
        return candidates(mixed, primary, lead, backing, choir, corrected)

    def test_first_pass_octaves_do_not_require_another_lead(self):
        for hz in (160., 260., 370.):
            with self.subTest(hz=hz):
                mixed = np.full(1400, hz)
                corrected = mixed * 2
                corrected[500:508] = hz
                self.assertFalse(self._plan(mixed, mixed * 2, corrected).any())
                # 非八度移調或漏檢都不算已修復。
                self.assertTrue(self._plan(mixed, mixed * 2, mixed * 1.5).any())
                self.assertTrue(self._plan(mixed, mixed * 2, mixed * 0).any())

    def test_keep_full_plan_for_concentrated_or_distributed_conflicts(self):
        mixed = np.full(1800, 260.)
        primary = mixed * 2
        expected = self._plan(mixed, primary, mixed)
        self.assertTrue(expected.any())
        for gap in (slice(500, 565), slice(0, None, 4)):
            corrected = primary.copy()
            corrected[gap] = mixed[gap]
            np.testing.assert_array_equal(self._plan(mixed, primary, corrected), expected)

    def test_keep_following_lower_voice_even_when_both_estimates_agree(self):
        mixed = np.full(1800, 260.)
        primary = mixed * 2
        primary[1300:1550] = 260
        mask = self._plan(mixed, primary, primary.copy())
        self.assertTrue(mask[1300:1550].all())

    def test_only_resolved_phrase_is_skipped(self):
        mixed = np.full(4400, 260.)
        primary = mixed * 2
        primary[1400:3000] = mixed[1400:3000] = 0
        corrected = primary.copy()
        corrected[3000:] = mixed[3000:]
        mask = self._plan(mixed, primary, corrected)
        self.assertFalse(mask[:1400].any())
        self.assertTrue(mask[3000:].all())

    def test_octave_spike_without_voicing_a_breath(self):
        p = np.full(200, 612.)
        p[40:42] = 306
        p[100:115] = 0
        f = smooth_register(p)
        self.assertEqual(f[40],612)
        np.testing.assert_array_equal(p==0,f==0)

    def test_weight_respects_choice_and_register(self):
        cur = np.full(300, 310.)
        alt = cur.copy()
        alt[101:220] *= 2
        wave = np.ones((len(cur)*441,2), dtype='f')
        use = np.ones_like(cur)
        use[:40] = 0
        weight = content_weight(wave, wave, cur, alt, use)
        self.assertEqual(weight[17], 0.)
        self.assertGreater(weight[170],weight[71])
        self.assertTrue(np.all((weight>=0)&(weight<=1)))


if __name__ == "__main__":
    unittest.main()
