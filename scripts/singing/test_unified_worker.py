"""單一統一常駐工作程序（Pinned-RAM 熱切換＋串流分塊半精度）離線單元測試。"""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf
import torch
from torch import nn

import unified_worker as uw
from giant_rvc import RATE


class UnifiedWorkerTests(unittest.TestCase):
    def test_startup_imports_every_singing_module(self):
        # 快取鍵用常駐程序啟動當下的腳本指紋。延後到第一首歌才匯入的模組，載到的可能是之後才改的版本。
        folder = Path(uw.__file__).resolve().parent
        # performance.py 是轉唱後另外執行的分析，不在常駐程序內，也不列入指紋。
        expected = sorted(path.stem for path in folder.glob("*.py")
                          if not path.name.startswith("test_") and path.stem != "performance")
        self.assertIn("mastering", expected)
        code = "import json, sys, unified_worker; print(json.dumps(sorted(set(sys.modules) & set(%r))))" % expected
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
        out = subprocess.run([sys.executable, "-B", "-c", code], cwd=folder, env=env, capture_output=True,
                             text=True, timeout=120, check=True).stdout
        self.assertEqual(json.loads(out.strip().splitlines()[-1]), expected)

    def test_model_parking_enforces_mutual_exclusion_and_parks_cleanly(self):
        m_giant = nn.Linear(4, 4)
        m_rvc = nn.Linear(4, 4)
        parking = uw.ModelParking(use_cuda=False, pin_cpu=False)
        parking.register("giant", [m_giant], park_immediately=True)
        parking.register("rvc", [m_rvc], park_immediately=True)
        self.assertIsNone(parking.active_slot)

        parking.activate("giant")
        self.assertEqual(parking.active_slot, "giant")
        parking.activate("rvc")
        self.assertEqual(parking.active_slot, "rvc")
        parking.park_all()
        self.assertIsNone(parking.active_slot)

    def test_parse_request_validates_stage_and_absolute_render_job(self):
        with TemporaryDirectory() as root:
            ok_dir = Path(root) / "render-abc123"
            stage, job = uw.parse_request(f'{{"stage":"giant","job":"{str(ok_dir).replace(chr(92), chr(92)*2)}"}}')
            self.assertEqual(stage, "giant")
            self.assertEqual(job, ok_dir)

            with self.assertRaises(ValueError):
                uw.parse_request('{"stage":"bad","job":"C:/render-1"}')
            with self.assertRaises(ValueError):
                uw.parse_request('{"stage":"rvc","job":"relative/render-1"}')
            with self.assertRaises(ValueError):
                uw.parse_request('{"stage":"rvc","job":"C:/not-a-render-dir"}')

    def test_separate_streaming_bf16_matches_single_and_handles_oom(self):
        sizes = []

        def fake_net(x):
            sizes.append(len(x))
            if len(sizes) == 2 and len(x) == 2:
                raise torch.cuda.OutOfMemoryError()
            return torch.stack((x, x * 0.5, -x), dim=1)

        with TemporaryDirectory() as tmp, patch.object(torch.cuda, "is_available", return_value=False), \
                patch.object(torch.cuda, "empty_cache") as release:
            job = Path(tmp)
            audio = np.random.default_rng(7).uniform(-0.35, 0.35, (RATE, 2)).astype("f")
            sf.write(job / "input.wav", audio, RATE, subtype="FLOAT")
            uw.separate_streaming_bf16(job, fake_net, 16384, 8192, 2, use_bf16=True)
            release.assert_called_once()
            self.assertEqual(sizes[:3], [2, 2, 1])
            expected = [sf.read(job / name, dtype="float32")[0] for name in ("lead.wav", "backing.wav", "music.wav", "vocals.wav")]

            sizes.clear()
            uw.separate_streaming_bf16(job, fake_net, 16384, 8192, 1, use_bf16=False)
            for name, ref in zip(("lead.wav", "backing.wav", "music.wav", "vocals.wav"), expected):
                np.testing.assert_allclose(ref, sf.read(job / name, dtype="float32")[0], atol=1e-6)

    def test_unified_worker_always_parks_models_even_on_error(self):
        fake_giant = nn.Linear(4, 4)
        fake_vc = SimpleNamespace(net_g=nn.Linear(4, 4), hubert_model=nn.Linear(4, 4))
        fake_rmvpe = SimpleNamespace(model=nn.Linear(4, 4))

        with patch.object(uw.base, "load_giant", return_value=(fake_giant, 16384, 8192)), \
                patch.object(uw.base, "load_rvc", return_value=(fake_vc, fake_rmvpe)), \
                patch.object(torch.cuda, "is_available", return_value=False):
            worker = uw.UnifiedSingingWorker({"giantBf16": True}, second_lead_dir=Path("C:/second"), guide_lead_pitch=True)
            self.assertIsNone(worker.parking.active_slot)

            with TemporaryDirectory() as root:
                job = Path(root) / "render-test"
                job.mkdir()

                with patch.object(uw, "separate_streaming_bf16") as sep, \
                        patch.object(uw.guided_rvc, "convert") as conv:
                    worker.run_stage("giant", job)
                    sep.assert_called_once()
                    self.assertIsNone(worker.parking.active_slot)

                    worker.run_stage("rvc", job)
                    conv.assert_called_once()
                    self.assertIsNone(worker.parking.active_slot)

                # 模擬二次主唱分離：必須清空常駐顯卡並呼叫 duet_giant.refine
                (job / "duet-plan.npz").touch()
                with patch.object(uw.duet_giant, "refine", side_effect=RuntimeError("boom")):
                    with self.assertRaisesRegex(RuntimeError, "boom"):
                        worker.run_stage("giant", job)
                    self.assertIsNone(worker.parking.active_slot)


if __name__ == "__main__":
    unittest.main()
