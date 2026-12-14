"""僅使用合成音高，無需模型或 GPU。"""

import unittest

import numpy as np

if __package__:
    from .phrase_register import extend_low_phrases
else:
    from phrase_register import extend_low_phrases


def pair(following, *, gap=30, anchor=250, start=160):
    raw = np.concatenate((np.full(anchor, start), np.zeros(gap), following)).astype("f")
    raised = raw.copy()
    raised[:anchor] *= 2
    return raw, raised


class PhraseRegisterTest(unittest.TestCase):
    def test_carries_register_without_filling_gaps_or_mutating_inputs(self):
        verse = np.r_[np.full(80, 180.), np.zeros(8), np.full(125, 186.),
                      np.zeros(32), np.full(200, 205.)]
        raw, raised = pair(verse)
        before = raw.copy(), raised.copy()
        result = extend_low_phrases(raw, raised)
        np.testing.assert_array_equal(result, raw * 2)
        self.assertEqual(result.dtype, raw.dtype)
        np.testing.assert_array_equal(raw, before[0])
        np.testing.assert_array_equal(raised, before[1])

    def test_no_anchor_no_changes(self):
        for raw in (np.array([]), np.zeros(500), np.full(500, 180.)):
            np.testing.assert_array_equal(extend_low_phrases(raw, raw), raw)

    def test_no_propagation_across_unrelated_phrases(self):
        note = np.full(200, 190.)
        for raw, raised in (pair(note, anchor=50), pair(note, gap=160), pair(note, gap=19),
                            pair(note, start=105), pair(note[:70]), pair(np.full(200, 245.)),
                            pair(np.r_[note, np.full(24, 340.)])):
            np.testing.assert_array_equal(extend_low_phrases(raw, raised), raised)

    def test_shallow_pickup_lands_at_original_chorus_pitch(self):
        pickup = np.r_[np.linspace(155., 250., 25), np.full(225, 250.)]
        raw, raised = pair(pickup, start=185)
        out = extend_low_phrases(raw, raised)
        self.assertGreater(out[-250], 195.)
        self.assertLess(out[-250], 250.)
        np.testing.assert_array_equal(out[-225:], raw[-225:])

    def test_do_not_edit_broken_or_unstable_pickup(self):
        for idx, value in ((10, 0.), (10, 75.), (32, 320.)):
            pickup = np.r_[np.linspace(155., 250., 25), np.full(225, 250.)]
            pickup[idx] = value
            raw, raised = pair(pickup, start=185)
            np.testing.assert_array_equal(extend_low_phrases(raw, raised), raised)


if __name__ == "__main__":
    unittest.main()
