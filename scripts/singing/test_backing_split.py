"""僅使用合成音高與波形，無需模型或 GPU。"""

import unittest

import numpy as np

if __package__:
    from .backing_split import (
        detect_dual_conflict,
        follow_stereo_pan,
        runs,
        smooth_backing_f0,
        soften_backing,
    )
else:
    from backing_split import (
        detect_dual_conflict,
        follow_stereo_pan,
        runs,
        smooth_backing_f0,
        soften_backing,
    )


class BackingSplitTests(unittest.TestCase):
    def _stereo_tone(self, n_frames_10ms: int, amp_l: float, amp_r: float) -> np.ndarray:
        n = n_frames_10ms * 441
        t = np.arange(n, dtype=np.float32) / 44100.0
        wave = np.sin(2.0 * np.pi * 440.0 * t)
        return np.stack([wave * amp_l, wave * amp_r], axis=1).astype(np.float32)

    def test_solo_song_does_not_trigger(self):
        n = 600
        primary = np.full(n, 300.0)
        mixed = np.full(n, 302.0)
        lead = self._stereo_tone(n, 0.2, 0.2)
        backing = self._stereo_tone(n, 0.01, 0.01)
        mask = detect_dual_conflict(primary, mixed, lead, backing)
        self.assertFalse(mask.any())

    def test_sustained_duet_conflict_is_detected_and_choir_excluded(self):
        n = 800
        primary = np.full(n, 100.0)
        mixed = np.full(n, 100.0)
        mixed[200:500] = 270.0  # 3 秒男女疊唱音高衝突
        lead = self._stereo_tone(n, 0.1, 0.1)
        backing = self._stereo_tone(n, 0.01, 0.01)
        backing[200 * 441 : 500 * 441] = self._stereo_tone(300, 0.15, 0.15)

        mask = detect_dual_conflict(primary, mixed, lead, backing)
        self.assertTrue(mask[220:480].all())
        self.assertFalse(mask[:100].any())
        self.assertFalse(mask[600:].any())
        self.assertEqual(len(runs(mask)), 1)

        # 合唱區段不觸發分軌
        choir = np.zeros(n, dtype=bool)
        choir[200:500] = True
        self.assertFalse(detect_dual_conflict(primary, mixed, lead, backing, choir).any())

    def test_smooth_backing_f0_removes_single_frame_spike(self):
        f0 = np.array([0.0, 0.0, 250.0, 252.0, 520.0, 251.0, 250.0, 0.0])
        out = smooth_backing_f0(f0)
        self.assertEqual(out[0], 0.0)
        self.assertEqual(out[-1], 0.0)
        self.assertAlmostEqual(float(out[4]), 252.0, delta=2.0)

    def test_soften_backing_attenuates_extremes(self):
        sr = 48000
        t = np.arange(sr // 2, dtype=np.float32) / float(sr)
        rms = lambda x: float(np.sqrt(np.mean(x[sr // 10 :] ** 2)))
        low = 0.2 * np.sin(2.0 * np.pi * 50.0 * t)
        mid = 0.2 * np.sin(2.0 * np.pi * 1000.0 * t)
        high = 0.2 * np.sin(2.0 * np.pi * 12000.0 * t)
        self.assertLess(rms(soften_backing(low, sr)), rms(low) * 0.2)
        self.assertGreater(rms(soften_backing(mid, sr)), rms(mid) * 0.85)
        self.assertLess(rms(soften_backing(high, sr)), rms(high) * 0.45)

    def test_follow_stereo_pan_tracks_reference_balance(self):
        sr = 48000
        n = sr // 2
        t = np.arange(n, dtype=np.float32) / float(sr)
        mono = (0.2 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)

        # 單聲道參考（左右相同）→ 輸出保持居中
        center_ref = np.stack([mono, mono], axis=1)
        centered = follow_stereo_pan(mono, center_ref, sr)
        np.testing.assert_allclose(centered[:, 0], centered[:, 1], atol=1e-5)

        # 偏左參考 → 輸出左聲道明顯大於右聲道
        left_ref = np.stack([mono * 1.0, mono * 0.2], axis=1)
        panned = follow_stereo_pan(mono, left_ref, sr)
        l_rms = float(np.sqrt(np.mean(panned[4800:, 0] ** 2)))
        r_rms = float(np.sqrt(np.mean(panned[4800:, 1] ** 2)))
        self.assertGreater(l_rms, r_rms * 2.5)


if __name__ == "__main__":
    unittest.main()
