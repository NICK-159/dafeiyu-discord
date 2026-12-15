"""離線核對二次分離的網格、工作目錄與常駐狀態，不載入模型。"""
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
import sys
from unittest.mock import patch

import numpy as np
import torch

import duet_giant
import guided_rvc


class DuetWorkerTests(unittest.TestCase):
    def test_windows_match_full_song_grid(self):
        # 包含歌曲頭尾、兩段重疊上下文與不滿一幀的尾端。
        chunk = 640000
        hop = chunk // 4
        pad = chunk - hop
        samples = 12345 * 441 - 63
        intervals = [(0, 75), (5500, 5600), (5670, 5900), (12200, 12345)]
        mask = np.zeros(12345, dtype=bool)
        for a, b in intervals:
            mask[a:b] = True
        expected = []
        for block, start in enumerate(range(0, samples + pad, hop)):
            left, right = start - pad, start - pad + chunk
            if any(left < min(samples, (b + 165) * 441)
                   and right > max(0, (a - 165) * 441) for a, b in intervals):
                expected.append(block)
        self.assertEqual(duet_giant.windows(mask, samples, chunk), expected)
        self.assertEqual(duet_giant.windows(np.zeros_like(mask), samples, chunk), [])

    def test_precision_restored_even_when_second_model_fails(self):
        original = torch.backends.cuda.matmul.allow_tf32
        try:
            torch.backends.cuda.matmul.allow_tf32 = True
            with TemporaryDirectory() as folder:
                job = Path(folder)
                np.savez(job / "duet-plan.npz", allowed=np.ones(3, dtype=bool))

                def fail(*args):
                    self.assertFalse(torch.backends.cuda.matmul.allow_tf32)
                    raise ValueError("second model failed")

                with patch.object(duet_giant, "_load", fail):
                    with self.assertRaisesRegex(ValueError, "second model failed"):
                        duet_giant.refine(job, {}, job)
                self.assertTrue(torch.backends.cuda.matmul.allow_tf32)
        finally:
            torch.backends.cuda.matmul.allow_tf32 = original

    def test_resume_uses_existing_guide_when_second_voice_is_missing(self):
        pipeline = SimpleNamespace(t_pad=320, window=160)
        with TemporaryDirectory() as folder:
            job = Path(folder)
            (job / "guided.wav").touch()
            f0 = np.full(504, 305., dtype="f")
            np.savez(job / "duet-plan.npz", f0=f0, frames=504, allowed=np.ones(500, bool))
            with patch.object(guided_rvc, "_audio", return_value=np.zeros(500 * 160)), \
                    patch.object(guided_rvc, "_estimate_lead", return_value=np.zeros(500)):
                path, frames, pitch = guided_rvc._resume(job, pipeline, None)
            self.assertEqual(path, job / "guided.wav")
            self.assertEqual(frames, 504)
            np.testing.assert_array_equal(pitch, f0)

    def test_resume_rejects_a_mismatched_plan_before_inference(self):
        with TemporaryDirectory() as folder:
            job = Path(folder)
            np.savez(job / "duet-plan.npz", allowed=np.ones(5, bool), frames=10, f0=np.ones(10))
            with self.assertRaisesRegex(ValueError, "plan"):
                guided_rvc._resume(job, SimpleNamespace(t_pad=320, window=160), None)

    def test_single_run_does_not_reload_giant_for_second_pass(self):
        with TemporaryDirectory() as folder:
            job = Path(folder)
            config = job / "settings.json"
            config.write_text("{}", encoding="utf-8")
            (job / "duet-plan.npz").touch()
            argv = ["duet_giant.py", "giant", str(config), "--second-lead", folder, folder]
            with patch.object(sys, "argv", argv), patch.object(torch, "set_num_threads"), \
                    patch.object(duet_giant, "refine") as refine, \
                    patch.object(duet_giant.base, "load_giant") as load:
                duet_giant.main()
                load.assert_not_called()
                refine.assert_called_once_with(job.resolve(), {}, job)

    def test_single_run_guided_switch_is_optional(self):
        with TemporaryDirectory() as folder:
            job = Path(folder)
            config = job / "settings.json"
            config.write_text("{}", encoding="utf-8")
            for flags in ([], ["--second-lead", folder]):
                argv = ["guided_rvc.py", "rvc", str(config), *flags, folder]
                with patch.object(sys, "argv", argv), patch.object(torch, "set_num_threads"), \
                        patch.object(guided_rvc.base, "load_rvc", return_value=(1, 2)), \
                        patch.object(guided_rvc, "convert") as convert:
                    guided_rvc.main()
                    convert.assert_called_once_with({}, job.resolve(), 1, 2, bool(flags))

    def test_only_resume_the_job_with_its_own_plan(self):
        vc = SimpleNamespace(pipeline=object())
        with TemporaryDirectory() as folder:
            root = Path(folder)
            plan = root / "first"
            plan.mkdir()
            (plan / "duet-plan.npz").touch()
            with patch.object(guided_rvc, "_resume", return_value=None) as resume, \
                    patch.object(guided_rvc, "_guide", return_value=None) as guide, \
                    patch.object(guided_rvc.base, "convert") as convert:
                guided_rvc.convert({}, plan, vc, None, True)
                guided_rvc.convert({}, root, vc, None, True)
                resume.assert_called_once_with(plan, vc.pipeline, None)
                guide.assert_called_once_with(root, vc.pipeline, None, True)
                convert.assert_not_called()


if __name__ == "__main__":
    unittest.main()
