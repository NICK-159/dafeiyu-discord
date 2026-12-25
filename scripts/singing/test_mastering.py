"""以合成波形核對響度量測與 true-peak limiter，無需模型或 GPU。"""
import json
import tracemalloc
import unittest
from unittest.mock import patch

import numpy as np
from scipy import signal

if __package__:
    from . import mastering
else:
    import mastering

RATE = 48000
CEILING = -1.5
# mastering 以四倍超取樣偵測峰值，對寬頻瞬態與高頻會低估。以下是對獨立估計的容許差（dB）：
# 單一突波與低頻幾乎沒有誤差；含鼓點起音的混音約 0.1 dB。
SMOOTH, MIX = .01, .15


def sine(freq, db, seconds, rate=RATE):
    return (10 ** (db / 20) * np.sin(2 * np.pi * freq * np.arange(int(seconds * rate)) / rate)).astype("f")


def song(seconds, seed=0):
    """中頻為主的立體聲雜訊加上稀疏的鼓點，峰值遠高於平均，接近真實混音。"""
    rng = np.random.default_rng(seed)
    n = int(seconds * RATE)
    x = signal.sosfilt(signal.butter(2, [200, 4000], "bandpass", fs=RATE, output="sos"), rng.standard_normal((n, 2)), axis=0)
    x *= (.7 + .3 * np.sin(2 * np.pi * .4 * np.arange(n) / RATE))[:, None] / x.std()
    hit = 6 * np.exp(-np.arange(960) / 100) * np.cos(2 * np.pi * 90 * np.arange(960) / RATE)
    for start in range(RATE // 3, n - 960, RATE * 2):
        x[start:start + 960] += hit[:, None]
    return x.astype("f")


PEAK_FILTER = signal.firwin(1537, 1 / 16, window=("kaiser", 12.))


def true_peak_db(x):
    """獨立於 mastering 的 true peak：16 倍超取樣、每側 48 個樣本的濾波器，通帶平坦到 22 kHz。

    不可改成與 mastering 相同的估計器，否則偵測變差時測試不會發現。
    """
    x = np.asarray(x, "d")
    x = x[:, None] if x.ndim == 1 else x
    return 20 * np.log10(np.abs(signal.resample_poly(x, 16, 1, axis=0, window=PEAK_FILTER)).max())


def detector_peak_db(x):
    """mastering 自己的估計（四倍、預設濾波器），整段一次算。只用來核對分段與最後防線。"""
    x = x[:, None] if x.ndim == 1 else x
    return 20 * np.log10(np.abs(signal.resample_poly(x, 4, 1, axis=0)).max())


def reference_lufs(x):
    """用規範表列的 48 kHz 係數整段計算，與 mastering 的分段實作互相核對。"""
    x = (x[:, None] if x.ndim == 1 else x).astype("d")
    y = signal.lfilter([1.53512485958697, -2.69169618940638, 1.19839281085285], [1, -1.69065929318241, .73248077421585], x, axis=0)
    y = signal.lfilter([1, -2, 1], [1, -1.99004745483398, .99007225036621], y, axis=0)
    total = np.r_[0, np.cumsum((y * y).sum(axis=1))]
    starts = np.arange(0, len(y) - 19200 + 1, 4800)
    power = (total[starts + 19200] - total[starts]) / 19200
    keep = power > 10 ** ((-70 + .691) / 10)
    keep &= power > power[keep].mean() / 10
    return -.691 + 10 * np.log10(power[keep].mean())


def gain_db(x, y):
    """逐樣本的增益（dB）。只看輸入夠大的樣本，避免除以接近零的值。"""
    loud = np.abs(x) > 1e-3
    return 20 * np.log10(y[loud] / x[loud]), loud


class LoudnessTests(unittest.TestCase):
    def test_k_weighting_matches_standard_coefficients(self):
        np.testing.assert_allclose(mastering._k_weighting(RATE), [
            [1.53512485958697, -2.69169618940638, 1.19839281085285, 1, -1.69065929318241, .73248077421585],
            [1, -2, 1, 1, -1.99004745483398, .99007225036621],
        ], atol=1e-9)

    def test_reference_sine(self):
        tone = sine(1000, -20, 5)
        self.assertAlmostEqual(mastering.integrated_lufs(tone, RATE), -23., delta=.2)
        self.assertAlmostEqual(mastering.integrated_lufs(tone.astype("d").tolist(), RATE), -23., delta=.2)
        # 左右各一份的能量加倍，響度多 3 dB。
        self.assertAlmostEqual(mastering.integrated_lufs(np.stack([tone, tone], axis=1), RATE), -20., delta=.2)
        self.assertAlmostEqual(mastering.integrated_lufs(np.stack([tone, tone * 0], axis=1), RATE), -23., delta=.2)
        self.assertAlmostEqual(mastering.integrated_lufs(sine(1000, -20, 5, 44100), 44100), -23., delta=.2)

    def test_matches_whole_song_reference(self):
        # 跨越多個 10 秒分段，尾端不足一個區塊。
        x = song(25.37) * .05
        self.assertAlmostEqual(mastering.integrated_lufs(x, RATE), reference_lufs(x), places=6)
        self.assertAlmostEqual(mastering.integrated_lufs(x[:, 0], RATE), reference_lufs(x[:, 0]), places=6)

    def test_gates_ignore_silence_and_quiet_passages(self):
        loud = sine(1000, -20, 20)
        level = mastering.integrated_lufs(loud, RATE)
        self.assertAlmostEqual(mastering.integrated_lufs(np.r_[loud, np.zeros(RATE * 20, "f")], RATE), level, delta=.1)
        self.assertAlmostEqual(mastering.integrated_lufs(np.r_[loud, sine(1000, -45, 20)], RATE), level, delta=.1)

    def test_relative_gate_follows_ebu_tech_3341(self):
        # EBU Tech 3341 的案例 3 與 5：立體聲 1 kHz 正弦，各段的 dBFS 與秒數。
        # 小聲段只比大聲段低 6–13 LU，相對閘門設錯（例如 −20 LU）會把它們算進去，結果偏到約 −24.2。
        for parts in ([(-36, 10), (-23, 60), (-36, 10)], [(-26, 20), (-20, 20), (-26, 20)]):
            with self.subTest(parts=parts):
                tone = np.concatenate([sine(1000, db, seconds) for db, seconds in parts])
                x = np.stack([tone, tone], axis=1)
                self.assertAlmostEqual(mastering.integrated_lufs(x, RATE), -23., delta=.1)
                self.assertAlmostEqual(reference_lufs(x), -23., delta=.1)

    def test_unmeasurable_input_returns_minus_infinity(self):
        for x in (np.zeros(0, "f"), np.zeros((0, 2), "f"), sine(1000, -20, .39), np.zeros((RATE * 2, 2), "f")):
            self.assertEqual(mastering.integrated_lufs(x, RATE), float("-inf"))


class LimiterTests(unittest.TestCase):
    def spike(self, level=1., channels=1):
        # 固定的直流底加上單一樣本突波：輸出除以輸入就是增益曲線。
        x = np.full((RATE * 2, channels), .1, "f")
        x[RATE, 0] = level
        return x[:, 0] if channels == 1 else x

    def test_single_sample_spike_is_limited_locally(self):
        for level in (1., 4.):
            with self.subTest(level=level):
                x = self.spike(level)
                y, reduction = mastering.limit_true_peak(x, RATE)
                self.assertEqual(y.shape, x.shape)
                self.assertLessEqual(true_peak_db(y), CEILING + SMOOTH)
                self.assertAlmostEqual(reduction, true_peak_db(x) - CEILING, delta=SMOOTH)
                # 增益在峰值前 5 ms 才開始下降，更早的樣本逐位元不變。
                # 突波在樣本之間的波形向兩側延伸約 10 個樣本，峰值範圍比突波本身略寬。
                early = RATE - RATE * 5 // 1000 - 16
                np.testing.assert_array_equal(y[:early], x[:early])
                change, _ = gain_db(x, y)
                self.assertTrue((change <= 0).all())
                self.assertAlmostEqual(change[RATE], -reduction, delta=.01)
                # 突波之前單調下降，之後單調回復。
                self.assertTrue((np.diff(change[:RATE + 1]) <= 1e-5).all())
                self.assertTrue((np.diff(change[RATE:]) >= -1e-5).all())
                # 增益是緩坡而不是階梯，否則本身就會製造爆音。
                self.assertLess(np.abs(np.diff(change)).max(), reduction / 50)
                # 回復是時間常數 80 ms 的指數曲線：衰減量剩 0.1 dB 之後的樣本幾乎不變。
                settled = RATE + int(RATE * (.01 + .08 * np.log(reduction / .1)))
                self.assertLess(np.abs(change[settled:]).max(), .1)
                self.assertGreater(np.abs(change[settled - RATE // 100]), .09)

    def test_release_time_sets_recovery_speed(self):
        x = self.spike()
        y, reduction = mastering.limit_true_peak(x, RATE)
        change, _ = gain_db(x, y)
        # 峰值後先維持約 2.6 ms，再以時間常數回復：80 ms 後剩下約 1/e。
        self.assertAlmostEqual(-change[RATE + RATE * 80 // 1000] / reduction, np.exp(-1), delta=.03)
        y, reduction = mastering.limit_true_peak(x, RATE, release_ms=10)
        change, _ = gain_db(x, y)
        self.assertLessEqual(true_peak_db(y), CEILING + SMOOTH)
        outside = np.abs(np.arange(len(x)) - RATE) > RATE * 50 // 1000
        self.assertLess(np.abs(change[outside]).max(), .1)

    def test_channels_share_one_gain_curve(self):
        x = self.spike(2., channels=2)
        y, reduction = mastering.limit_true_peak(x, RATE)
        left, _ = gain_db(x[:, 0], y[:, 0])
        right, _ = gain_db(x[:, 1], y[:, 1])
        # 突波只在左聲道，右聲道也要同步衰減，聲像才不會偏移。
        np.testing.assert_allclose(left, right, atol=1e-5)
        self.assertAlmostEqual(right[RATE], -reduction, delta=.01)

    def test_output_is_aligned_scaled_input(self):
        x = song(6) * .5
        y, reduction = mastering.limit_true_peak(x, RATE)
        self.assertGreater(reduction, 3)
        self.assertEqual((y.shape, y.dtype), (x.shape, np.dtype("f")))
        self.assertTrue(np.isfinite(y).all())
        self.assertLess(np.abs(y).max(), 1.)
        self.assertLessEqual(true_peak_db(y), CEILING + MIX)
        # 每個樣本都是原樣本乘上 0 到 1 之間的增益：沒有延遲、沒有反相、沒有放大。
        change, loud = gain_db(x, y)
        self.assertTrue(np.isfinite(change).all())
        self.assertTrue((change <= 0).all())
        np.testing.assert_array_equal(y[x == 0], 0)
        both = loud.all(axis=1)
        np.testing.assert_allclose(y[both, 0] / x[both, 0], y[both, 1] / x[both, 1], rtol=1e-5)

    def test_quiet_input_is_untouched(self):
        x = song(3) * .05
        keep = x.copy()
        y, reduction = mastering.limit_true_peak(x, RATE)
        self.assertEqual(reduction, 0)
        np.testing.assert_array_equal(y, keep)
        np.testing.assert_array_equal(x, keep)
        self.assertIsNot(y, x)

    def test_dense_overshoot_stays_under_ceiling(self):
        rng = np.random.default_rng(3)
        # 每個案例附上對獨立估計的容許差。方波與削波雜訊是偵測低估最多的訊號，不是音樂會有的內容。
        cases = dict(
            clipped=(np.clip(rng.standard_normal((RATE * 3, 2)) * 1.5, -1, 1), 1.7),
            square=(np.sign(np.sin(2 * np.pi * 997 * np.arange(RATE * 3) / RATE)) * .98, .2),
            bass=(sine(50, 4, 3), SMOOTH),
            bursts=(sine(80, 0, 3) * ((np.sin(2 * np.pi * 3 * np.arange(RATE * 3) / RATE) > .9) * 3 + .2), .1),
        )
        for name, (x, slack) in cases.items():
            with self.subTest(name=name):
                y, reduction = mastering.limit_true_peak(x.astype("f"), RATE)
                self.assertTrue(np.isfinite(y).all())
                self.assertLessEqual(true_peak_db(y), CEILING + slack)
                self.assertLess(np.abs(y).max(), 1.)
                self.assertAlmostEqual(reduction, true_peak_db(x.astype("f")) - CEILING, delta=slack)
                # 以 mastering 自己的估計量，輸出一定在上限內。
                self.assertLessEqual(detector_peak_db(y), CEILING + .01)

    def test_high_frequency_overshoot_stays_within_known_error(self):
        # 高頻正弦的峰值多半落在樣本之間。偵測低估的量隨頻率增加，超出這些界線表示偵測變差了。
        for freq, slack in [(1000, .05), (5000, .05), (10000, .1), (15000, .25), (19000, .4)]:
            with self.subTest(freq=freq):
                x = (1.3 * np.sin(2 * np.pi * freq * np.arange(RATE * 2) / RATE + .4)).astype("f")
                y, reduction = mastering.limit_true_peak(x, RATE)
                self.assertGreater(reduction, 3.5)
                self.assertLessEqual(true_peak_db(y), CEILING + slack)
                self.assertLess(np.abs(y).max(), 10 ** (CEILING / 20))

    def test_result_does_not_depend_on_chunking(self):
        x = song(4, seed=1) * .4
        for at in (4096, 4096 * 3 - 1, 4096 * 7 + 5):
            x[at] = 2.
        whole, most = mastering.limit_true_peak(x, RATE)
        with patch.object(mastering, "CHUNK", 4096):
            parts, reduction = mastering.limit_true_peak(x, RATE)
        np.testing.assert_allclose(parts, whole, rtol=1e-5, atol=1e-7)
        self.assertAlmostEqual(reduction, most, places=4)

    def test_residual_overshoot_is_trimmed(self):
        # 故意讓偵測少壓 0.5 dB，確認最後防線仍把輸出壓回上限。
        x = song(3) * .5
        with patch.object(mastering, "MARGIN_DB", -.5):
            y, reduction = mastering.limit_true_peak(x, RATE)
        self.assertLessEqual(detector_peak_db(y), CEILING + 1e-4)
        self.assertAlmostEqual(reduction, detector_peak_db(x) - CEILING, delta=.01)
        self.assertLessEqual(true_peak_db(y), CEILING + MIX)

    def test_ceiling_and_lookahead_options(self):
        x = self.spike()
        y, _ = mastering.limit_true_peak(x, RATE, ceiling_db=-6)
        self.assertLessEqual(true_peak_db(y), -6 + SMOOTH)
        y, _ = mastering.limit_true_peak(x, RATE, lookahead_ms=0, release_ms=0)
        self.assertLessEqual(true_peak_db(y), CEILING + SMOOTH)
        np.testing.assert_array_equal(y[:RATE - 20], x[:RATE - 20])
        np.testing.assert_array_equal(y[RATE + 20:], x[RATE + 20:])


class MasterTests(unittest.TestCase):
    def check_output(self, mix, out, info):
        self.assertEqual((out.shape, out.dtype), (mix.shape, np.dtype("f")))
        self.assertTrue(np.isfinite(out).all())
        if out.size:
            self.assertLess(np.abs(out).max(), 1.)
        json.dumps(info, allow_nan=False)
        self.assertEqual(set(info), {"input_lufs", "gain_db", "limiter_max_reduction_db", "limited_over_3db",
                                     "output_lufs", "true_peak_db"})

    def test_reaches_target_loudness_then_limits(self):
        for scale, target in ((.04, -15.), (.4, -15.), (.1, -12.)):
            with self.subTest(scale=scale, target=target):
                mix = song(12) * scale
                keep = mix.copy()
                out, info = mastering.master(mix, RATE, target)
                np.testing.assert_array_equal(mix, keep)
                self.check_output(mix, out, info)
                self.assertAlmostEqual(info["input_lufs"], reference_lufs(mix), places=5)
                self.assertAlmostEqual(info["gain_db"], target - info["input_lufs"], places=6)
                self.assertAlmostEqual(mastering.integrated_lufs(out, RATE), target, delta=.3)
                self.assertAlmostEqual(info["output_lufs"], reference_lufs(out), places=5)
                # 鼓點在調到目標響度後超過上限，由 limiter 壓回。
                self.assertGreater(info["limiter_max_reduction_db"], .5)
                self.assertLessEqual(true_peak_db(out), CEILING + MIX)
                self.assertAlmostEqual(info["true_peak_db"], detector_peak_db(out), delta=.01)
                # limiter 沒動到的地方只乘了靜態增益，嘴型資料乘同一個值才對得上。
                change, _ = gain_db(mix[:, 0], out[:, 0])
                self.assertAlmostEqual(change.max(), info["gain_db"], places=4)

    def test_reports_when_target_is_out_of_reach(self):
        # 目標太高時 limiter 變成響度最大化器：成品達不到目標，衰減超過 3 dB 的時間明顯增加。
        mix = song(12) * .1
        _, normal = mastering.master(mix, RATE, -15.)
        out, loud = mastering.master(mix, RATE, -8.)
        self.assertAlmostEqual(normal["output_lufs"], -15., delta=.3)
        self.assertLess(normal["limited_over_3db"], .001)
        self.assertLess(loud["output_lufs"], -8.5)
        self.assertAlmostEqual(loud["output_lufs"], reference_lufs(out), places=5)
        self.assertGreater(loud["limited_over_3db"], .01)
        # 比例就是增益曲線低於靜態增益 3 dB 以上的樣本數。
        change, heard = gain_db(mix[:, 0], out[:, 0])
        self.assertAlmostEqual(loud["limited_over_3db"], np.mean(change < loud["gain_db"] - 3) * heard.mean(),
                               delta=.002)
        # limiter 沒動作時成品只差靜態增益。
        quiet = song(5) * .01
        out, info = mastering.master(quiet, RATE, -30.)
        self.assertEqual((info["limiter_max_reduction_db"], info["limited_over_3db"]), (0, 0))
        self.assertAlmostEqual(info["output_lufs"], -30., places=6)
        self.assertAlmostEqual(reference_lufs(out), -30., places=4)

    def test_in_place_reuses_the_mix_buffer(self):
        mix = song(30) * .1
        expected, info = mastering.master(mix, RATE)
        work = mix.copy()
        tracemalloc.start()
        try:
            out, same = mastering.master(work, RATE, inplace=True)
            _, peak = tracemalloc.get_traced_memory()
            tracemalloc.reset_peak()
            mastering.master(mix, RATE)
            _, copied = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertIs(out, work)
        np.testing.assert_array_equal(out, expected)
        self.assertEqual(same, info)
        # 就地處理只多出 limiter 的增益曲線（與混音同大）與分段暫存，比另存一份少一整份混音。
        self.assertLess(peak, 1.5 * mix.nbytes)
        self.assertGreater(copied - peak, .9 * mix.nbytes)
        # 只有 float32 能就地處理；一維的單聲道也可以。
        with self.assertRaises(TypeError):
            mastering.master(mix.astype("d"), RATE, inplace=True)
        mono = mix[:, 0].copy()
        self.assertIs(mastering.master(mono, RATE, inplace=True)[0], mono)

    def test_gain_is_clamped(self):
        quiet = song(5).astype("d") * 1e-3
        out, info = mastering.master(quiet, RATE)
        self.check_output(quiet.astype("f"), out, info)
        self.assertEqual(info["gain_db"], 12.)
        np.testing.assert_allclose(out, quiet * 10 ** (12 / 20), rtol=1e-6)
        _, info = mastering.master(song(5) * 2, RATE, max_gain_db=6)
        self.assertEqual(info["gain_db"], -6.)

    def test_mono_keeps_shape(self):
        mix = song(5)[:, 0] * .1
        out, info = mastering.master(mix, RATE)
        self.check_output(mix, out, info)
        self.assertAlmostEqual(info["gain_db"], -15. - reference_lufs(mix), places=5)
        self.assertLessEqual(true_peak_db(out), CEILING + MIX)
        y, _ = mastering.limit_true_peak(mix * 20, RATE)
        self.assertEqual(y.shape, mix.shape)

    def test_short_or_silent_input_does_not_raise(self):
        cases = [np.zeros((n, 2), "f") + .5 for n in (0, 1, 100, RATE * 39 // 100)]
        cases += [case[:, 0] for case in cases] + [np.zeros((RATE * 2, 2), "f")]
        for mix in cases:
            with self.subTest(shape=mix.shape):
                out, info = mastering.master(mix, RATE)
                self.check_output(mix, out, info)
                # 響度量不到就不調整，只剩 limiter。
                self.assertIsNone(info["input_lufs"])
                self.assertIsNone(info["output_lufs"])
                self.assertEqual((info["gain_db"], info["limited_over_3db"]), (0, 0))
                np.testing.assert_array_equal(out, mix)
        out, info = mastering.master(np.zeros((RATE * 2, 2), "f"), RATE)
        self.assertIsNone(info["true_peak_db"])
        # 太短而量不到響度的片段仍受 limiter 保護。
        out, info = mastering.master(np.ones((100, 2), "f"), RATE)
        self.assertLessEqual(true_peak_db(out), CEILING + .1)
        self.assertGreater(info["limiter_max_reduction_db"], 1.5)


if __name__ == "__main__":
    unittest.main()
