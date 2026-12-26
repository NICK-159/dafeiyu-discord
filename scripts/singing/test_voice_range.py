"""僅使用合成音高，無需模型或 GPU。"""

import unittest

import numpy as np

if __package__:
    from . import voice_range
    from .voice_range import CEIL, FLOOR, clamped_frames, pitch_bins, plan_register
else:
    import voice_range
    from voice_range import CEIL, FLOOR, clamped_frames, pitch_bins, plan_register


def song(*phrases, gap=30):
    """每句是一串 (Hz, 幀數)，句間留 gap 幀無聲。"""
    parts = []
    for phrase in phrases:
        parts += [np.full(n, float(hz)) for hz, n in phrase] + [np.zeros(gap)]
    return np.concatenate(parts[:-1])


def octaves(old, new):
    """各有聲幀移動的八度數。無聲幀必須維持無聲，移動必須是整八度。"""
    np.testing.assert_array_equal(new == 0, old == 0)
    shift = np.log2(new[old > 0] / old[old > 0])
    np.testing.assert_array_equal(shift, np.rint(shift))
    return shift


def melody():
    """決定性的合成歌：主歌與副歌的級進旋律、滑音、顫音、子音斷點、短片段與八度尖刺。

    分布比照實測的女聲歌（中位約 262 Hz、音域約 18 個半音）。亂數用固定的線性同餘數列，
    數值不隨 numpy 版本改變。
    """
    state = [20251226]

    def pick(n):
        state[0] = (state[0] * 1103515245 + 12345) % 2 ** 31
        return state[0] // 65536 % n

    scale = [0, 2, 4, 5, 7, 9, 11]
    parts = []
    for index in range(40):
        chorus = index % 10 >= 6
        degree = 4 + 3 * chorus + pick(3)
        notes = []
        for _ in range(4 + pick(5)):
            degree = min(max(degree + pick(5) - 2, 2 + 3 * chorus), 8 + 4 * chorus)
            hz = 130.8 * 2 ** ((scale[degree % 7] + 12 * (degree // 7)) / 12)
            n = 15 + pick(45)
            note = hz * 2 ** (.3 * np.sin(2 * np.pi * 5.5 * np.arange(n) / 100) * (np.arange(n) > 25) / 12)
            if notes and pick(4):
                # 與前一個音以 30 ms 的滑音相連。
                note[:3] = notes[-1][-1] * (note[3] / notes[-1][-1]) ** (np.arange(1, 4) / 4)
            elif notes:
                notes.append(np.zeros(2 + pick(3)))
            if not pick(40):
                note[:2] *= 2  # 起音的八度尖刺
            notes.append(note)
        parts += notes + [np.zeros(25 + pick(100))]
        if not pick(4):
            parts += [np.full(8 + pick(22), 196 * 2 ** (scale[pick(7)] / 12)), np.zeros(30 + pick(150))]
    return np.concatenate(parts[:-1])


MELODY = melody()


VERSE = [(174, 30), (196, 60), (220, 60), (262, 80)]
CHORUS = [(262, 60), (330, 80), (392, 60), (440, 30), (523, 10)]
FEMALE = song(*[VERSE] * 4, *[CHORUS] * 4)
HIGH = [(620, 60), (700, 60), (830, 60), (880, 30)]
LOW = [(160, 200)]
MID = [(280, 400)]


class SongRegisterTests(unittest.TestCase):
    def test_comfortable_song_is_untouched(self):
        before = FEMALE.copy()
        new, info = plan_register(FEMALE)
        np.testing.assert_array_equal(new, before)
        np.testing.assert_array_equal(FEMALE, before)
        self.assertEqual((info["k0"], info["phrase_switches"], info["phrases"]["0"]), (0, 0, 8))
        self.assertEqual((info["switches"], info["octaves"]), (0, {"0": 1.}))
        self.assertEqual((info["before"]["p5"], info["before"]["p50"]), (174., 262.))
        self.assertEqual(info["after"], info["before"])

    def test_low_song_rises_as_a_whole(self):
        verse = [(140, 60), (155, 60), (165, 60), (185, 60)]
        chorus = [(hz * 2 ** (7 / 12), n) for hz, n in verse]
        f0 = song(*[verse] * 4, *[chorus] * 4)
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, f0 * 2)
        self.assertEqual((info["k0"], info["switches"], info["phrases"]["1"]), (1, 0, 8))
        self.assertEqual(info["octaves"], {"1": 1.})
        self.assertGreater(info["before"]["below_floor"], .1)
        self.assertEqual(info["after"]["below_floor"], 0)
        self.assertEqual(info["after"]["p50"], 2 * info["before"]["p50"])

    def test_high_song_drops_as_a_whole(self):
        verse = [(523, 60), (587, 60), (620, 80)]
        f0 = song(*[verse] * 4, *[HIGH] * 4)
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, f0 / 2)
        self.assertEqual((info["k0"], info["switches"], info["before"]["p50"]), (-1, 0, 620.))
        self.assertEqual(info["after"]["above_ceil"], 0)

    def test_transposed_song_keeps_one_register(self):
        # 只移音高數值的同一首歌：每個移調都整首用同一個八度，不出現句間切換。
        for semitones in range(-12, 13):
            with self.subTest(semitones=semitones):
                shift = 1 if semitones <= -3 else -1 if semitones >= 10 else 0
                f0 = FEMALE * 2 ** (semitones / 12)
                new, info = plan_register(f0)
                self.assertTrue(np.all(octaves(f0, new) == shift))
                self.assertEqual((info["switches"], info["octaves"]), (0, {str(shift): 1.}))
                self.assertEqual(info["after"]["below_floor"], 0)

    def test_moving_the_whole_song_needs_a_clear_gain(self):
        # 略低於舒適區時維持原八度，差距夠大才整首移動。
        for hz, shift in [(195, 0), (185, 1)]:
            with self.subTest(hz=hz):
                f0 = song(*[[(hz, 300)]] * 4)
                new, info = plan_register(f0)
                np.testing.assert_array_equal(new, f0 * 2 ** shift)
                self.assertEqual(info["k0"], shift)

    def test_neighbouring_stable_phrases_agree(self):
        # 舊門檻讓 164 Hz 的句子升八度、166 Hz 的不升。
        f0 = song([(164, 200)], [(166, 200)])
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, f0 * 2)
        self.assertEqual(info["switches"], 0)

    def test_octave_limits_of_a_phrase(self):
        high = song(*[HIGH] * 4, [(138, 100)], *[HIGH] * 4)
        new, info = plan_register(high)
        self.assertEqual(info["k0"], -1)
        self.assertTrue(np.all(octaves(high, new)[high[high > 0] == 138] >= 0))
        low = song(*[[(140, 200)]] * 3, [(400, 100)], *[[(140, 200)]] * 2)
        new, info = plan_register(low)
        self.assertEqual((info["k0"], info["phrase_switches"], info["switches"]), (1, 2, 2))
        np.testing.assert_array_equal(new, np.where(low == 400, 400, low * 2))

    def test_phrase_median_stays_in_range_even_when_cost_prefers_moving(self):
        # 近半的幀遠高於上限，成本偏向整句降八度，但中位 290 Hz 降了會低於下限。
        # 整句留在原八度，越界的那個音由上限保護單獨降。
        f0 = song([(290, 110), (850, 105)])
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, np.where(f0 == 850, 425, f0))
        self.assertEqual((info["phrases"], info["folded"]), ({"-1": 0, "0": 1, "1": 0}, 1))
        # 近半的幀遠低於下限，成本偏向整句升八度，但中位 393 Hz 升了會高於上限。
        f0 = song([(76, 90), (393, 110)])
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, f0)
        self.assertEqual(info["phrases"]["0"], 1)

    def test_raised_phrase_does_not_leap_over_higher_neighbours(self):
        # 130 Hz 的句子單獨升八度會變得比原本較高的 200 Hz 鄰句還高，寧可連鄰句一起升。
        f0 = song(*[[(450, 300)]] * 2, [(200, 200)], [(130, 200)], [(200, 200)])
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, np.where(f0 == 450, 450, f0 * 2))
        self.assertEqual((info["k0"], info["phrase_switches"], info["switches_near"]), (0, 1, 1))

    def test_close_phrases_resist_switching_more_than_distant_ones(self):
        # 同一個低句：緊接在前後句之間時維持原八度，隔 3 秒就值得升。
        for gap, shift in [(30, 0), (300, 1)]:
            with self.subTest(gap=gap):
                f0 = song([(400, 300)], [(140, 200)], [(400, 300)], gap=gap)
                new, info = plan_register(f0)
                np.testing.assert_array_equal(new, np.where(f0 == 140, 140 * 2 ** shift, f0))
                self.assertEqual((info["k0"], info["phrase_switches"]), (0, 2 * shift))

    def test_disabled_keeps_pitch_and_still_reports(self):
        f0 = song(LOW, [(800, 60)])
        new, info = plan_register(f0, False)
        np.testing.assert_array_equal(new, f0)
        self.assertIs(voice_range.last_info, info)
        self.assertEqual((info["planned"], info["clamped"], info["k0"]), (False, 60, 0))
        self.assertEqual((info["switches"], info["octaves"]), (0, {"0": 1.}))
        _, info = plan_register(f0)
        self.assertIs(voice_range.last_info, info)
        self.assertTrue(info["planned"])

    def test_rejects_pitch_that_is_not_finite(self):
        # 無限大曾讓折回的迴圈停不下來，常駐程序會卡死而不是回報失敗。
        for bad in (np.inf, np.nan):
            for enabled in (True, False):
                f0 = np.full(400, 300.)
                f0[100:103] = bad
                voice_range.last_info = None
                with self.assertRaisesRegex(ValueError, "invalid pitch"):
                    plan_register(f0, enabled)
                self.assertIsNone(voice_range.last_info)

    def test_bimodal_duet_phrase_does_not_shift_high_vocals_over_ceiling(self):
        # 男女對唱被合軌或和聲接成同一樂句（中位音仍偏低，但高音段 p85 升八度會破 740 Hz）。
        # 整句必須維持原八度，避免高音副歌被推爆後觸發句內尖刺折回。
        chorus = np.r_[np.full(40, 370.), np.zeros(2), np.full(12, 415.), np.zeros(2),
                       np.full(12, 440.), np.zeros(2), np.full(40, 370.),
                       np.full(12, 494.), np.full(40, 392.)]
        felix = np.r_[np.full(65, 92.), np.full(65, 104.), np.full(65, 116.)]
        duet = np.r_[*[np.r_[chorus, np.zeros(10), felix, np.zeros(30)] for _ in range(6)]]
        new, info = plan_register(duet)
        np.testing.assert_array_equal(new, duet)
        self.assertEqual((info["spikes"], info["folded"], info["switches_abrupt"]), (0, 0, 0))
        self.assertEqual(info["octaves"], {"0": 1.})


class PhraseTests(unittest.TestCase):
    def test_short_fragment_follows_nearest_long_phrase(self):
        for neighbour, shift in [(160, 1), (300, 0)]:
            f0 = song([(neighbour, 200)], [(140, 30)], [(neighbour, 200)])
            new, _ = plan_register(f0)
            self.assertTrue(np.all(octaves(f0, new) == shift))

    def test_distant_fragment_follows_phrases_not_the_initial_guess(self):
        # 全曲初值是不動，但每個長句都為了 830 Hz 的句尾降八度。
        # 離長句 2 秒的片段要跟著降，否則同一個音會比整首高一個八度。
        phrase = [(330, 150), (466, 100), (830, 40)]
        f0 = np.r_[song(*[phrase] * 8), np.zeros(200), np.full(25, 466.), np.zeros(200), song(*[phrase] * 2)]
        new, info = plan_register(f0)
        self.assertEqual((info["k0"], info["phrases"]["-1"]), (0, 10))
        np.testing.assert_array_equal(new, f0 / 2)
        self.assertEqual((info["switches"], info["octaves"]), (0, {"-1": 1.}))
        # 遠處的片段沿用最近長句的八度，不是第一句或多數句的八度。
        f0 = np.r_[song([(140, 25)], [(140, 300)]), np.zeros(150), song(*[[(500, 300)]] * 3),
                   np.zeros(200), np.full(25, 140.)]
        new, info = plan_register(f0)
        self.assertEqual((info["k0"], info["phrases"]["1"], info["phrase_switches"]), (0, 1, 1))
        np.testing.assert_array_equal(new[:355], f0[:355] * 2)
        np.testing.assert_array_equal(new[355:], f0[355:])

    def test_short_fragment_is_not_moved_out_of_range(self):
        # 中位 400 Hz 的片段升八度會越過上限。越界不到 150 ms，上限保護不會把它折回，
        # 只有片段自己的檢查擋得住。
        f0 = song(LOW, [(380, 12), (400, 13)], LOW)
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, np.where(f0 >= 380, f0, f0 * 2))
        self.assertEqual((info["spikes"], info["folded"]), (0, 0))
        # 全是越界音的片段也一樣留在原八度。
        f0 = song(LOW, [(450, 20)], LOW)
        new, _ = plan_register(f0)
        np.testing.assert_array_equal(new, np.where(f0 == 450, 450, f0 * 2))
        # 整首降八度時，180 Hz 的片段跟著降會變成 90 Hz 的超低音；310 Hz 的片段可以跟。
        for hz, shift in [(180, 0), (310, -1)]:
            with self.subTest(hz=hz):
                f0 = song(HIGH, HIGH, [(hz, 30)], HIGH, HIGH)
                new, info = plan_register(f0)
                self.assertEqual(info["phrases"]["-1"], 4)
                np.testing.assert_array_equal(new, np.where(f0 == hz, hz * 2. ** shift, f0 / 2))

    def test_phrase_needs_350_ms_to_be_judged_on_its_own(self):
        for frames, shift in [(34, 0), (35, 1)]:
            with self.subTest(frames=frames):
                f0 = np.full(frames, 140.)
                new, info = plan_register(f0)
                np.testing.assert_array_equal(new, f0 * 2 ** shift)
                self.assertEqual(sum(info["phrases"].values()), shift)

    def test_long_phrase_splits_at_middle_pause(self):
        for pause, count, low in [(15, 2, 280), (10, 1, 140)]:
            with self.subTest(pause=pause):
                f0 = np.r_[np.full(600, 140.), np.zeros(pause), np.full(600, 500.)]
                new, info = plan_register(f0)
                self.assertEqual(sum(info["phrases"].values()), count)
                np.testing.assert_array_equal(new, np.where(f0 == 140, low, f0))

    def test_any_input_moves_whole_octaves_only(self):
        rng = np.random.default_rng(5)
        for dtype in ("f", "d"):
            for _ in range(20):
                parts = []
                for _ in range(rng.integers(1, 30)):
                    n = rng.integers(3, 400)
                    notes = rng.uniform(70, 1000) * 2 ** (np.cumsum(rng.normal(0, .3, n)) / 12)
                    notes[rng.random(n) < .02] *= rng.choice([.5, 2.])
                    parts += [notes, np.zeros(rng.integers(1, 150))]
                f0 = np.concatenate(parts).astype(dtype)
                before = f0.copy()
                new, info = plan_register(f0)
                moved = octaves(f0.astype(float), new.astype(float))
                self.assertEqual(new.dtype, f0.dtype)
                np.testing.assert_array_equal(f0, before)
                # 摘要與逐幀比對輸出入的結果一致。
                self.assertEqual(info["switches"], np.count_nonzero(np.diff(moved)))
                self.assertAlmostEqual(sum(info["octaves"].values()), 1, places=3)
                self.assertGreaterEqual(info["switches"], info["switches_near"])
                self.assertGreaterEqual(info["switches_near"], info["switches_abrupt"])
        for f0 in (np.array([]), np.zeros(500), np.full(20, 900.)):
            new, info = plan_register(f0)
            octaves(f0, new)
            self.assertEqual(info["switches"], 0)


class CeilingTests(unittest.TestCase):
    def test_only_the_spike_is_folded(self):
        f0 = song(LOW, [(200, 100), (400, 3), (200, 100)], LOW)
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, np.where(f0 == 400, 400, f0 * 2))
        self.assertEqual((info["spikes"], info["folded"]), (1, 0))
        # 規劃器只看長句，整首都升八度；逐幀比對才看得到尖刺沒有跟著升。
        self.assertEqual((info["phrase_switches"], info["switches"], info["switches_abrupt"]), (0, 2, 2))

    def test_spike_is_at_most_140_ms_between_leaps(self):
        # 兩側都是大跳的越界音：140 ms 以內算尖刺，再長就是持續的高音，兩者都只降那個音。
        for frames, counts in [(14, (1, 0)), (15, (0, 1))]:
            with self.subTest(frames=frames):
                f0 = song(MID, [(300, 60), (900, frames), (300, 60)], MID)
                new, info = plan_register(f0)
                np.testing.assert_array_equal(new, np.where(f0 == 900, 450, f0))
                self.assertEqual((info["spikes"], info["folded"]), counts)
        # 7 個半音以上的跳動才是音的交界。較小的跳動屬於同一個音，短暫越界留給粗音高夾限。
        for semitones, folded in [(6.5, False), (7.5, True)]:
            with self.subTest(semitones=semitones):
                peak = 600 * 2 ** (semitones / 12)
                f0 = song(MID, [(600, 60), (peak, 10), (600, 60)], MID)
                new, info = plan_register(f0)
                np.testing.assert_array_equal(new, np.where((f0 == peak) & folded, peak / 2, f0))
                self.assertEqual((info["spikes"], info["folded"]), (int(folded), 0))

    def test_vibrato_is_never_folded_frame_by_frame(self):
        for frames, shift in [(120, -1), (60, 0)]:
            with self.subTest(frames=frames):
                note = 750 + 40 * np.sin(2 * np.pi * 5.5 * np.arange(frames) / 100)
                self.assertTrue(np.any(note > CEIL))
                f0 = np.r_[song(MID), np.zeros(30), note, np.zeros(30), song(MID)]
                new, info = plan_register(f0)
                moved = octaves(f0, new)
                # 越界累積不到 150 ms 時整個音留給粗音高夾限，否則整個音一起降。
                self.assertTrue(np.all(moved[400:400 + frames] == shift))
                self.assertTrue(np.all(np.delete(moved, np.s_[400:400 + frames]) == 0))
                self.assertEqual((info["spikes"], info["folded"]), (0, -shift))

    def test_sustained_high_run_drops_only_its_voiced_segment(self):
        run = np.r_[np.full(20, 600.), np.full(30, 830.), np.full(20, 600.)]
        f0 = np.r_[song(MID), np.zeros(30), np.full(100, 280.), np.zeros(5), run, np.zeros(5),
                   np.full(100, 280.), np.zeros(30), song(MID)]
        new, info = plan_register(f0)
        expected = f0.copy()
        expected[535:605] /= 2
        np.testing.assert_array_equal(new, expected)
        self.assertEqual((info["k0"], info["phrase_switches"], info["folded"]), (0, 0, 1))
        # 句內只隔 50 ms 就換八度，診斷欄位要看得到。
        self.assertEqual((info["switches"], info["switches_near"], info["switches_abrupt"]), (2, 2, 2))

    def test_fold_stops_at_leaps_and_never_sinks_a_note_below_floor(self):
        # 同一個有聲段裡以大跳相接的低音不跟著降，否則 300 Hz 會變成 150 Hz。
        f0 = song(MID, [(300, 100), (830, 30), (300, 100)], MID)
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, np.where(f0 == 830, 415, f0))
        self.assertEqual((info["spikes"], info["folded"]), (0, 1))
        # 偵測在長音中途掉了一幀八度：前後兩半各自降，掉下去的那一幀不再往下掉。
        f0 = song(MID, [(840, 20), (420, 1), (840, 20)], MID)
        new, _ = plan_register(f0)
        np.testing.assert_array_equal(new, np.where(f0 == 840, 420, f0))
        # 3.2 秒的連續滑音：只有 200 ms 在上限以上，整段降八度會讓一半的幀掉到 110 Hz。
        up = 220 * (800 / 220) ** np.linspace(0, 1, 52)[1:-1]
        down = 800 * (330 / 800) ** np.linspace(0, 1, 52)[1:-1]
        f0 = np.r_[np.full(150, 220.), up, np.full(20, 800.), down, np.full(50, 330.)]
        self.assertGreaterEqual(np.count_nonzero(f0 > CEIL), 15)
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, f0)
        self.assertEqual((info["folded"], info["after"]["below_floor"]), (0, 0))
        # 超過上限兩個八度的音連降兩次。
        f0 = song(MID, [(1700, 40)], MID, gap=5)
        new, info = plan_register(f0)
        np.testing.assert_array_equal(new, np.where(f0 == 1700, 425, f0))
        self.assertEqual((info["folded"], info["octaves"]), (2, {"-2": .0476, "0": .9524}))


class DiagnosticsTests(unittest.TestCase):
    def test_switches_count_what_the_output_actually_does(self):
        # 片段留在原八度、前後句降八度：規劃器沒有切換，輸出卻換了兩次。
        f0 = song(HIGH, HIGH, [(180, 30)], HIGH, HIGH)
        _, info = plan_register(f0)
        self.assertEqual((info["k0"], info["phrase_switches"]), (-1, 0))
        self.assertEqual((info["switches"], info["switches_near"], info["switches_abrupt"]), (2, 2, 0))
        self.assertEqual(info["octaves"], {"-1": .9655, "0": .0345})
        # 間隔以無聲幀數計：1.2 秒以內算相鄰。
        for gap, counts in [(120, (1, 1, 0)), (121, (1, 0, 0))]:
            with self.subTest(gap=gap):
                f0 = np.r_[np.full(300, 140.), np.zeros(gap), np.full(300, 500.), np.zeros(400),
                           np.full(300, 500.), np.zeros(400), np.full(300, 500.)]
                new, info = plan_register(f0)
                np.testing.assert_array_equal(new, np.where(f0 == 140, 280, f0))
                self.assertEqual((info["switches"], info["switches_near"], info["switches_abrupt"]), counts)
        # 不到 200 ms 的間隔不是換句，算句內換八度。
        for gap, abrupt in [(19, 2), (20, 0)]:
            with self.subTest(gap=gap):
                f0 = song(MID, [(830, 40)], MID, gap=gap)
                new, info = plan_register(f0)
                np.testing.assert_array_equal(new, np.where(f0 == 830, 415, f0))
                self.assertEqual((info["switches"], info["switches_near"], info["switches_abrupt"]), (2, 2, abrupt))


class MelodyRegressionTests(unittest.TestCase):
    # 合成歌整體移調後的規劃結果。欄位：移調半音數、多數幀移動的八度、長句間切換、
    # 逐幀切換、尖刺、折回，規劃後低於下限與高於上限的幀比例。
    # 調整 voice_range 的常數後，先確認每一列的變化是想要的，再更新這張表。
    EXPECTED = [
        (-12, 1, 0, 0, 0, 0, 0.0, 0.0),
        (-11, 1, 0, 2, 1, 0, 0.0, 0.0),
        (-10, 1, 0, 2, 1, 0, 0.0, 0.0),
        (-9, 1, 0, 2, 1, 0, 0.0, 0.0),
        (-8, 1, 0, 2, 1, 0, 0.0, 0.0),
        (-7, 1, 0, 4, 2, 0, 0.0, 0.0),
        (-6, 1, 0, 4, 2, 0, 0.0, 0.0),
        (-5, 1, 0, 4, 2, 0, 0.0, 0.0),
        (-4, 1, 0, 8, 4, 0, 0.0, 0.0),
        (-3, 1, 0, 8, 4, 0, 0.0, 0.0),
        (-2, 0, 0, 0, 0, 0, 0.0408, 0.0),
        (-1, 0, 0, 0, 0, 0, 0.0, 0.0),
        (0, 0, 0, 0, 0, 0, 0.0, 0.0),
        (1, 0, 0, 2, 1, 0, 0.0, 0.0),
        (2, 0, 0, 2, 1, 0, 0.0, 0.0),
        (3, 0, 0, 2, 1, 0, 0.0, 0.0),
        (4, 0, 0, 2, 1, 0, 0.0, 0.0),
        (5, 0, 0, 4, 2, 0, 0.0, 0.0),
        (6, 0, 0, 4, 2, 0, 0.0, 0.0),
        (7, 0, 0, 4, 2, 0, 0.0, 0.0),
        (8, 0, 0, 8, 4, 0, 0.0, 0.0),
        (9, 0, 0, 8, 4, 0, 0.0, 0.0),
        (10, 0, 0, 12, 4, 5, 0.0, 0.0037),
        (11, -1, 0, 0, 0, 0, 0.0, 0.0),
        (12, -1, 0, 0, 0, 0, 0.0, 0.0),
    ]

    def test_melody_matches_the_measured_distribution(self):
        notes = MELODY[MELODY > 0]
        self.assertEqual((len(MELODY), len(notes)), (13160, 9211))
        p1, p5, p50, p99 = np.percentile(notes, [1, 5, 50, 99])
        self.assertAlmostEqual(p5, 174, delta=3)
        self.assertAlmostEqual(p50, 262, delta=5)
        self.assertAlmostEqual(12 * np.log2(p99 / p1), 17.6, delta=1)

    def test_transposed_melody(self):
        for row in self.EXPECTED:
            with self.subTest(semitones=row[0]):
                f0 = MELODY * 2 ** (row[0] / 12)
                new, info = plan_register(f0)
                moved = octaves(f0, new)
                values, counts = np.unique(moved, return_counts=True)
                actual = (row[0], int(values[counts.argmax()]), info["phrase_switches"], info["switches"],
                          info["spikes"], info["folded"], info["after"]["below_floor"], info["after"]["above_ceil"])
                self.assertEqual(actual, row)

    def test_design_targets_on_the_melody(self):
        by_shift = {row[0]: row for row in self.EXPECTED}
        # 原曲不動；模擬男聲（−8）整首升八度後沒有超低音；模擬高音歌整首降八度。
        np.testing.assert_array_equal(plan_register(MELODY)[0], MELODY)
        self.assertEqual(by_shift[-8][1:3] + by_shift[-8][6:], (1, 0, 0., 0.))
        self.assertEqual(by_shift[12][1:3], (-1, 0))
        # 能整首放進可用音域的移調都沒有長句間切換。
        self.assertEqual({row[2] for row in self.EXPECTED}, {0})


class PitchBinTests(unittest.TestCase):
    def test_untrained_bins_use_nearest_trained_embedding(self):
        f0 = np.array([0., 100., 700., 729., 800., 1000.])
        bins = pitch_bins(f0)
        self.assertEqual(bins.dtype, np.int32)
        np.testing.assert_array_equal(bins[[0, 3, 4, 5]], [1, 188, 188, 188])
        self.assertEqual(clamped_frames(f0), 2)
        # 夾限以外沿用 RVC 的編碼。
        f0 = np.arange(0, 762, dtype=float)
        lo, hi = 1127 * np.log(1 + np.array([50, 1100]) / 700)
        mel = 1127 * np.log(1 + f0 / 700)
        np.testing.assert_array_equal(pitch_bins(f0), np.rint(np.clip(1 + (mel - lo) * 254 / (hi - lo), 1, 255)))
        self.assertEqual((clamped_frames(f0), pitch_bins(f0).max()), (0, 194))
        self.assertLess(FLOOR, CEIL)


if __name__ == "__main__":
    unittest.main()
