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
        self.assertFalse(candidates(pitch, pitch*2, lead, backing, choir).any())
        self.assertFalse(candidates(pitch, pitch*2, lead, backing*0, ~choir).any())
        self.assertTrue(candidates(pitch, pitch*2, lead, backing, ~choir).any())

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
