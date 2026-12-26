import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "tts"))

try:
    import numpy as np
    from gsv_clarity_eq import apply_clarity_eq, build_clarity_sos
except ImportError:
    np = None


@unittest.skipIf(np is None, "清晰度 EQ 測試需要 numpy")
class ClarityEqTest(unittest.TestCase):
    sr = 32000

    def _sine(self, freq: float, seconds: float = 0.5) -> "np.ndarray":
        t = np.arange(int(self.sr * seconds), dtype=np.float32) / float(self.sr)
        return (0.2 * np.sin(2.0 * np.pi * freq * t)).astype(np.float32)

    def _rms(self, x: "np.ndarray") -> float:
        # 略過開頭 50ms 瞬態
        steady = x[int(self.sr * 0.05) :]
        return float(np.sqrt(np.mean(steady.astype(np.float64) ** 2)))

    def test_zero_strength_is_passthrough(self):
        wav = self._sine(1000.0, 0.2)
        out = apply_clarity_eq(wav, self.sr, 0.0)
        self.assertIs(out, wav)

    def test_frequency_response_direction(self):
        # 50 Hz 低頻（高通應顯著衰減）
        low = self._sine(50.0)
        low_out = apply_clarity_eq(low, self.sr, 1.0)
        self.assertLess(self._rms(low_out), self._rms(low) * 0.65)

        # 280 Hz 悶濁頻段（應略微衰減）
        mud = self._sine(280.0)
        mud_out = apply_clarity_eq(mud, self.sr, 1.0)
        self.assertLess(self._rms(mud_out), self._rms(mud) * 0.85)

        # 3200 Hz 咬字臨場頻段（應適度提升）
        presence = self._sine(3200.0)
        presence_out = apply_clarity_eq(presence, self.sr, 1.0)
        self.assertGreater(self._rms(presence_out), self._rms(presence) * 1.25)

    def test_strength_monotonic_and_finite(self):
        presence = self._sine(3200.0)
        r_mid = self._rms(apply_clarity_eq(presence, self.sr, 0.5))
        r_full = self._rms(apply_clarity_eq(presence, self.sr, 1.0))
        self.assertGreater(r_mid, self._rms(presence))
        self.assertGreater(r_full, r_mid)
        self.assertEqual(build_clarity_sos(self.sr, 1.0).shape, (4, 6))
        self.assertEqual(build_clarity_sos(self.sr, 1.0, "claude").shape, (4, 6))
        self.assertEqual(build_clarity_sos(self.sr, 1.0, "claude-noshelf").shape, (3, 6))
        self.assertEqual(build_clarity_sos(self.sr, 1.0, "natural").shape, (4, 6))
        self.assertEqual(build_clarity_sos(self.sr, 1.0, "natural-noshelf").shape, (3, 6))
        self.assertEqual(apply_clarity_eq(np.zeros(0, dtype=np.float32), self.sr, 1.0).size, 0)

    def test_claude_profile_preserves_280hz_more_than_v1(self):
        # 280 Hz 女聲基頻：claude 曲線（切 450 Hz）應比 v1（切 280 Hz）保留更多溫暖基頻
        f0 = self._sine(280.0)
        r_v1 = self._rms(apply_clarity_eq(f0, self.sr, 1.0, "v1"))
        r_claude = self._rms(apply_clarity_eq(f0, self.sr, 1.0, "claude"))
        self.assertGreater(r_claude, r_v1)

        # 450 Hz 悶濁共鳴：claude 應比 v1 衰減更多
        box = self._sine(450.0)
        b_v1 = self._rms(apply_clarity_eq(box, self.sr, 1.0, "v1"))
        b_claude = self._rms(apply_clarity_eq(box, self.sr, 1.0, "claude"))
        self.assertLess(b_claude, b_v1)

        # noshelf 曲線不拉 10 kHz
        air = self._sine(10000.0)
        a_shelf = self._rms(apply_clarity_eq(air, self.sr, 1.0, "claude"))
        a_noshelf = self._rms(apply_clarity_eq(air, self.sr, 1.0, "claude-noshelf"))
        self.assertLess(a_noshelf, a_shelf)

        with self.assertRaises(ValueError):
            build_clarity_sos(self.sr, 1.0, "invalid")


if __name__ == "__main__":
    unittest.main()
