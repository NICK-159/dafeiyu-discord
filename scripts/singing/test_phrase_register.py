"""僅使用合成音高，無需模型或 GPU。"""

import unittest

import numpy as np

if __package__:
    from .phrase_register import extend_low_phrases, recover_short_dips, repair_octave_blips
else:
    from phrase_register import extend_low_phrases, recover_short_dips, repair_octave_blips


class ChoirOctavesTests(unittest.TestCase):
    def setUp(self):
        self.high = np.linspace(390., 480., 42)
        self.mixed = self.high.copy()
        self.mixed[:14] *= .5
        self.mixed[26:35] *= .5

    def check(self, expected, left=220, right=230, choir=True):
        raw = np.r_[np.full(12, left), 0., self.mixed, 0., np.full(12, right)]
        lead = np.r_[np.full(12, left), 0., self.high, 0., np.full(12, right)]
        mask = np.full(len(raw), choir)
        target = raw.copy()
        target[13:-13] = expected
        np.testing.assert_array_equal(recover_short_dips(raw.copy(), lead, mask), target)

    def test_keep_local_register_and_vibrato(self):
        self.check(self.high * .5)
        self.check(self.high, left=400, right=475)

    def test_skip_solo_and_conflicting_anchors(self):
        self.check(self.mixed, choir=False)
        self.check(self.mixed, right=460)
        self.check(self.mixed, left=0)

    def test_skip_when_reference_breaks_or_changes_octave(self):
        self.high[20] = 0
        self.check(self.mixed)
        self.high[20:] = self.mixed[20:] * .5
        self.check(self.mixed)

    def test_keep_single_switch_and_unvoiced_gap(self):
        self.mixed[26:] = self.high[26:]
        self.check(self.mixed)
        self.mixed[14] = 0.
        self.check(self.mixed)

    def test_skip_disagreement_and_split_run(self):
        self.mixed[26] = 0.
        self.check(self.mixed)
        self.mixed[26] = self.high[26] * .8
        self.check(self.mixed)


class ChoirBoundaryTests(unittest.TestCase):
    def bridge(self, gap=7):
        mixed = np.r_[np.full(12, 260.), np.full(6, 520.), np.zeros(gap),
                      np.full(14, 584.), np.full(8, 292.)]
        return mixed, np.r_[np.full(18, 520.), np.zeros(gap), np.full(22, 584.)]

    def apply(self, mixed, lead, mask=None):
        if mask is None:
            mask = np.ones(len(mixed), dtype=bool)
        result = recover_short_dips(mixed, lead, mask)
        np.testing.assert_array_equal(result == 0, mixed == 0)
        return result

    def test_rejoin_across_short_consonant(self):
        mixed, lead = self.bridge()
        expected = lead * .5
        np.testing.assert_array_equal(self.apply(mixed, lead), expected)
        np.testing.assert_array_equal(self.apply(expected, lead), expected)

    def test_no_link_over_breath_or_solo(self):
        for gap in (7, 12):
            mixed, lead = self.bridge(gap)
            mask = np.ones(len(mixed), dtype=bool)
            if gap == 7:
                mask[20] = False
            result = self.apply(mixed, lead, mask)
            np.testing.assert_array_equal(result[18:], mixed[18:])

    def test_keep_real_leap(self):
        mixed, _ = self.bridge()
        np.testing.assert_array_equal(self.apply(mixed, mixed), mixed)

    def test_low_attack_requires_both_sides(self):
        for prev, corrected in [(285., 320.), (160., 160.)]:
            mixed = np.r_[np.full(8, prev), 0., np.full(4, 160.), np.full(12, 320.)]
            expected = mixed.copy()
            expected[9:13] = corrected
            np.testing.assert_array_equal(self.apply(mixed, mixed * 2), expected)
            np.testing.assert_array_equal(self.apply(mixed, mixed), mixed)

    def test_short_tail_only(self):
        for length in [5, 12]:
            mixed = np.r_[np.full(12, 300.), np.full(length, 600.), 0.]
            lead = np.r_[np.full(len(mixed) - 1, 600.), 0.]
            expected = lead * .5 if length == 5 else mixed
            np.testing.assert_array_equal(self.apply(mixed, lead), expected)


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


class OctaveBlipTests(unittest.TestCase):
    def test_only_lower_octaves_supported_for_the_entire_dip_are_used(self):
        raw = np.array([350., 350., 175., 175., 350., 350., 700., 350., 350.])
        primary = np.full_like(raw, 350.)
        corrected = recover_short_dips(raw, primary)
        np.testing.assert_array_equal(corrected, [350.] * 6 + [700., 350., 350.])
        primary[3] = 0
        np.testing.assert_array_equal(recover_short_dips(raw, primary), raw)
        with self.assertRaisesRegex(ValueError, "unaligned"):
            recover_short_dips(raw, primary[:-1])

    def test_low_octave_error_can_affect_both_tracks(self):
        raw = np.array([200., 200., 100., 100., 200., 200.])
        np.testing.assert_array_equal(recover_short_dips(raw, raw), np.full_like(raw, 200.))

    def test_up_and_down_preserve_gaps_inputs_and_precision(self):
        for dtype in (np.float32, np.float64):
            original = np.array([260, 260, 528, 271, 272, 0, 375, 376, 189, 192,
                                 193, 194, 394, 395], dtype=dtype)
            before = original.copy()
            out = repair_octave_blips(original)
            self.assertEqual(out.dtype, original.dtype)
            np.testing.assert_array_equal(original, before)
            np.testing.assert_array_equal(out, [260, 260, 264, 271, 272, 0, 375, 376,
                                                378, 384, 386, 388, 394, 395])

    def test_mixed_octaves_on_a_glide_keep_the_middle_note(self):
        raw = np.array([508, 491, 233, 440, 211, 372, 359], dtype="f")
        np.testing.assert_array_equal(repair_octave_blips(raw), [508, 491, 466, 440, 422, 372, 359])

    def test_corrects_at_most_five_frames(self):
        raw = np.r_[300., 300., np.full(5, 150.), 300., 300.]
        np.testing.assert_array_equal(repair_octave_blips(raw), np.full(9, 300.))
        longer = np.r_[300., 300., np.full(6, 150.), 300., 300.]
        np.testing.assert_array_equal(repair_octave_blips(longer), longer)

    def test_unvoiced_unstable_and_non_octave_notes_stay_unchanged(self):
        for values in ([], [0, 0], [300, 300, 150, 0, 300, 300], [300, 150, 300, 300],
                       [300, 300, 150, 300], [300, 300, 150, 300, 380],
                       [250, 300, 150, 300, 300], [300, 300, 75, 300, 300],
                       [300, 300, 180, 300, 300], [300, 300, 150, 400, 400],
                       [300, 300, 600, 600, 600], [300, 301, 306, 307, 304, 302]):
            with self.subTest(values=values):
                raw = np.asarray(values, dtype="f")
                np.testing.assert_array_equal(repair_octave_blips(raw), raw)


if __name__ == "__main__":
    unittest.main()
