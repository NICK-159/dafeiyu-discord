"""以假換聲器和合成波形核對並行混音、母帶與診斷檔，不載入模型。"""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
from scipy.ndimage import gaussian_filter1d

import giant_rvc as rvc
from mastering import integrated_lufs, master
from test_mastering import true_peak_db


class MixGainTests(unittest.TestCase):
    def run_mix(self, read, gate, convert, n, cfg=(), prepare=None):
        # 使用已對齊的合成分軌，專測增益與並行行為。
        soxr = SimpleNamespace(resample=lambda x, src, dst: x)
        with TemporaryDirectory() as folder, patch.dict("sys.modules", {"soxr": soxr}), \
                patch.object(rvc.sf, "read", read), patch.object(rvc.sf, "write") as write, \
                patch.object(rvc, "activity", return_value=gate), patch.object(rvc.torch, "manual_seed"), \
                patch.object(rvc.random, "seed"), patch.object(np.random, "seed"):
            job = Path(folder)
            (job / "frames").write_text(str(n))
            if prepare:
                prepare(job)
            try:
                rvc.convert({"rvcIndex": "", **dict(cfg)}, job, SimpleNamespace(vc_single=convert), None)
            except Exception:
                write.assert_not_called()
                raise
            write.assert_called_once()
            self.assertEqual(write.call_args.args[2:], (rvc.RATE,))
            self.assertEqual(write.call_args.kwargs, dict(subtype="PCM_16"))
            # 工作目錄隨即刪除，嘴型強度與診斷檔先讀出來。
            self.levels = np.fromfile(job / "vocal.rms", "<f4")
            report = job / "render.json"
            self.report = json.loads(report.read_text(encoding="utf8")) if report.is_file() else None
            return write.call_args.args[1]

    def song(self, seconds=4):
        # 318 Hz 的人聲配 1 kHz 的伴奏。活動遮罩全開，換聲器原樣回傳人聲。
        n = seconds * rvc.RATE
        t = np.arange(n, dtype="f")
        lead = np.repeat(.1 * np.sin(t / 24)[:, None], 2, axis=1)
        music = np.repeat(.05 * np.sin(t / 7.6)[:, None], 2, axis=1)
        stems = dict(lead=lead, backing=lead * .05, vocals=lead * 1.05, music=music)
        samples = (12000 * np.sin(t / 24)).astype("int16")
        return n, stems, np.ones((n + 479) // 480, dtype="f"), samples

    def run_song(self, stems, gate, samples, **options):
        return self.run_mix(lambda path, dtype: (stems[path.stem], 44100), gate,
                            lambda *args: (None, (rvc.RATE, samples)), len(stems["lead"]), **options)

    def test_parallel_mix_matches_whole_song_interpolation(self):
        n = 10 * rvc.RATE + 4123
        t = np.arange(n, dtype="f")
        lead = np.stack([.1 * np.sin(t / 24), .1 * np.cos(t / 28)], axis=1)
        backing = lead * (.04 + .035 * np.sin(t[:, None] / 12000))
        vocals = lead + backing
        vocals[10000:33000] = 0
        stems = dict(lead=lead, backing=backing, vocals=vocals, music=lead * .5)
        gate = np.linspace(.1, .9, (n + 479) // 480, dtype="f")
        samples = (12000 * np.sin(t / 21)).astype("int16")
        reading, converting = Event(), Event()

        def read(path, dtype):
            if path.stem == "lead":
                reading.set()
                self.assertTrue(converting.wait(5))
            return stems[path.stem], 44100

        def convert(*args):
            converting.set()
            self.assertTrue(reading.wait(5))
            self.assertEqual(args[3:], ("rmvpe", "", .12, 0, .25, .33))
            # 換聲前要清掉上一首留下的診斷資料。
            self.assertEqual(rvc.segment_short, [])
            self.assertIsNone(rvc.voice_range.last_info)
            rvc.segment_short += [0, 400]
            rvc.voice_range.last_info = dict(k0=1, after=dict(below_floor=0.))
            return None, (rvc.RATE, samples)

        rvc.segment_short.append(800)
        rvc.voice_range.last_info = dict(k0=-1)
        actual = self.run_mix(read, gate, convert, n)
        # 原本的串行公式。尾端不足一幀，並跨越十秒插值邊界。
        rel = 20 * np.log10((rvc.rms(backing, 480) + 1e-7) / (np.percentile(rvc.rms(lead, 480), 90) + 1e-7))
        support = gaussian_filter1d(np.clip((rel + 31) / 10, 0, 1), 3)
        ref = np.std(vocals.mean(1))
        mask = gaussian_filter1d(np.clip((rvc.rms(vocals, 480) / (.012 * ref) - .5) / 1.5, 0, 1), 1.5)
        gain = np.maximum(gate, support) * mask
        y = samples.astype("f") / 32768
        y *= np.interp(np.arange(n) / 480, np.arange(len(gain)), gain).astype("f")
        scale = min(10., ref / np.std(y))
        y *= scale
        expected = stems["music"] * .75 + .85 * y[:, None]
        fade = np.linspace(0, 1, 1200, dtype="f")[:, None]
        expected[:1200] *= fade
        expected[-1200:] *= fade[::-1]
        # 成品是同一份混音過母帶：先調到預設的 −15 LUFS，再限制 true peak。
        expected, info = master(expected, rvc.RATE, -15)
        np.testing.assert_array_equal(actual, expected)
        self.assertAlmostEqual(integrated_lufs(actual, rvc.RATE), -15, delta=.5)
        self.assertLessEqual(np.abs(actual).max(), 10 ** (-1.5 / 20))
        gain = 10 ** (info["gain_db"] / 20)
        self.assertNotAlmostEqual(gain, 1, delta=.1)
        np.testing.assert_allclose(self.levels, rvc.rms(y[:, None], 2400) * (.85 * gain), rtol=1e-5)
        self.assertEqual(self.report, dict(
            seconds=round(n / rvc.RATE, 3), register=dict(k0=1, after=dict(below_floor=0.)),
            segment_padding=[0, 400], rvc_peak=round(float(np.abs(samples).max()) / 32768, 4),
            vocal_scale=round(float(scale), 4), single_batch=False,
            mastering=dict(target_lufs=-15, **info)))

    def test_mouth_envelope_follows_static_master_gain_only(self):
        n, stems, gate, samples = self.song()
        quiet = self.run_song(stems, gate, samples, cfg={"targetLufs": -24})
        quiet_levels, quiet_info = self.levels, self.report["mastering"]
        loud = self.run_song(stems, gate, samples)
        loud_levels, loud_info = self.levels, self.report["mastering"]
        self.assertEqual((quiet_info["target_lufs"], loud_info["target_lufs"]), (-24, -15))
        self.assertEqual((quiet_info["limiter_max_reduction_db"], loud_info["limiter_max_reduction_db"]), (0, 0))
        self.assertAlmostEqual(integrated_lufs(quiet, rvc.RATE), -24, delta=.1)
        self.assertAlmostEqual(integrated_lufs(loud, rvc.RATE), -15, delta=.1)
        # 目標差 9 dB，混音與嘴型強度都差同樣的倍數，人聲伴奏比不變。
        step = 10 ** ((loud_info["gain_db"] - quiet_info["gain_db"]) / 20)
        self.assertAlmostEqual(step, 10 ** (9 / 20), places=3)
        np.testing.assert_allclose(loud, quiet * step, rtol=1e-5, atol=1e-7)
        np.testing.assert_allclose(loud_levels, quiet_levels * step, rtol=1e-5)

        # 伴奏的突波讓 limiter 動作。嘴型強度仍只乘靜態增益，不跟著瞬間衰減。
        spiked = dict(stems, music=stems["music"].copy())
        spiked["music"][2 * rvc.RATE:2 * rvc.RATE + 48] = 1.3
        mix = self.run_song(spiked, gate, samples)
        info = self.report["mastering"]
        self.assertGreater(info["limiter_max_reduction_db"], 3)
        self.assertLessEqual(info["true_peak_db"], -1.5)
        self.assertGreater(info["limited_over_3db"], 0)
        # 以獨立的估計核對，不靠母帶自己回報的數字。方形突波是寬頻訊號，偵測會略為低估。
        self.assertLessEqual(true_peak_db(mix), -1.5 + .15)
        gain = 10 ** ((info["gain_db"] - loud_info["gain_db"]) / 20)
        np.testing.assert_allclose(self.levels, loud_levels * gain, rtol=1e-5)
        # 突波一秒以外的混音同樣只差靜態增益。
        np.testing.assert_allclose(mix[:rvc.RATE], loud[:rvc.RATE] * gain, rtol=1e-5, atol=1e-7)
        np.testing.assert_allclose(mix[-rvc.RATE:], loud[-rvc.RATE:] * gain, rtol=1e-5, atol=1e-7)

    def test_mouth_envelope_matches_vocal_level_in_master(self):
        # 沒有伴奏時，成品就是人聲乘 .85 與母帶增益，嘴型強度應等於成品的 50 ms 強度。
        n, stems, gate, samples = self.song()
        stems["music"] = np.zeros_like(stems["music"])
        mix = self.run_song(stems, gate, samples)
        self.assertEqual(self.report["mastering"]["limiter_max_reduction_db"], 0)
        self.assertEqual(len(self.levels), n // 2400)
        # 頭尾各一幀含淡入淡出，嘴型強度取自淡化前。
        np.testing.assert_allclose(self.levels[1:-1], rvc.rms(mix[:, :1], 2400)[1:-1], rtol=1e-4)

    def test_report_marks_single_batch_and_is_optional(self):
        n, stems, gate, samples = self.song(1)
        self.run_song(stems, gate, samples, prepare=lambda job: (job / "single").touch())
        self.assertIs(self.report["single_batch"], True)
        # 沒有規劃器摘要（例如換聲器沒有取音高）時仍寫出其餘欄位。
        self.assertIsNone(self.report["register"])
        # 診斷檔寫不進去時照常輸出混音與嘴型強度。
        mix = self.run_song(stems, gate, samples, prepare=lambda job: (job / "render.json").mkdir())
        self.assertIsNone(self.report)
        self.assertEqual(mix.shape, (n, 2))
        self.assertEqual(len(self.levels), n // 2400)

    def test_memory_fallback_leaves_marker_for_report(self):
        import torch
        import unified_worker as uw

        audio = np.random.default_rng(3).uniform(-.3, .3, (rvc.RATE, 2)).astype("f")
        splitters = dict(giant=lambda job, net, batch: rvc.separate(job, net, 16384, 8192, batch),
                         unified=lambda job, net, batch: uw.separate_streaming_bf16(job, net, 16384, 8192, batch))
        for name, split in splitters.items():
            with self.subTest(name), TemporaryDirectory() as folder, \
                    patch.object(torch.Tensor, "cuda", lambda x: x), patch.object(torch.cuda, "empty_cache"), \
                    patch.object(torch.cuda, "is_available", return_value=False), \
                    patch.object(rvc.sf, "read", return_value=(audio, rvc.RATE)), patch.object(rvc.sf, "write"):
                job = Path(folder)
                failed = []

                def net(x):
                    if len(x) == 2 and not failed:
                        failed.append(True)
                        raise torch.cuda.OutOfMemoryError()
                    return torch.stack((x, x, x), dim=1)

                split(job, lambda x: torch.stack((x, x, x), dim=1), 2)
                self.assertFalse((job / "single").exists())
                split(job, net, 2)
                self.assertTrue((job / "single").is_file())

    def test_accepts_output_short_by_less_than_one_frame_tail(self):
        # 分段補齊後 RVC 只會少掉不足一幀的尾端，補零後照常混音。
        n, stems, gate, samples = self.song(1)
        mix = self.run_song(stems, gate, samples[:n - 720])
        self.assertEqual(mix.shape, (n, 2))

    def test_short_clip_preserves_original_frames_and_limits_fade(self):
        wave = np.full((rvc.RATE, 2), .1, dtype="f")
        samples = np.zeros(rvc.RATE, dtype="int16")
        for frames in (1, 480, rvc.RATE // 2):
            with self.subTest(frames=frames):
                mix = self.run_mix(lambda path, dtype: (wave, 44100), np.ones(100),
                                   lambda *args: (None, (rvc.RATE, samples)), frames)
                self.assertEqual(mix.shape, (frames, 2))
                self.assertGreater(np.max(mix), 0.)

    def test_releases_idle_cuda_memory_before_conversion_only_when_initialized(self):
        n = rvc.RATE
        wave = np.full((n, 2), .1, dtype="f")
        samples = np.full(n, 100, dtype="int16")
        for initialized in (False, True):
            with self.subTest(initialized=initialized), \
                    patch.object(rvc.torch.cuda, "is_initialized", return_value=initialized), \
                    patch.object(rvc.torch.cuda, "empty_cache") as empty_cache:
                def convert(*args):
                    self.assertEqual(empty_cache.call_count, int(initialized))
                    return None, (rvc.RATE, samples)

                self.run_mix(lambda path, dtype: (wave, 44100), np.ones(100), convert, n)
                self.assertEqual(empty_cache.call_count, int(initialized))

    def test_background_failure_propagates_before_mix(self):
        wave = np.zeros((rvc.RATE, 2), dtype="f")

        def read(path, dtype):
            if path.stem == "lead":
                raise OSError("lead unavailable")
            return wave, 44100

        def convert(*args):
            return None, (rvc.RATE, np.zeros(len(wave), dtype="int16"))

        with self.assertRaisesRegex(OSError, "lead unavailable"):
            self.run_mix(read, np.ones(100), convert, len(wave))

    def test_conversion_failure_does_not_write_mix(self):
        wave = np.zeros((rvc.RATE, 2), dtype="f")
        with self.assertRaisesRegex(ValueError, "RVC conversion failed"):
            self.run_mix(lambda path, dtype: (wave, 44100), np.ones(100),
                         lambda *args: (None, (rvc.RATE, None)), len(wave))


if __name__ == "__main__":
    unittest.main()
