"""以小型 CPU 網路確認前饋分批沒有切到注意力或改變權重。"""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf
import torch
from torch import nn

from giant_rvc import RATE, separate, _tile_feed_forward, _TiledFeedForward


class RMSNorm(nn.Module):
    def forward(self, x):
        return nn.functional.normalize(x, dim=-1)


class FeedForward(nn.Module):
    def __init__(self):
        super().__init__()
        self.net = nn.Sequential(RMSNorm(), nn.Linear(8, 32), nn.GELU(), nn.Dropout(.1),
                                 nn.Linear(32, 8), nn.Dropout(.1))


class TiledFeedForwardTests(unittest.TestCase):
    def test_preserves_noncontiguous_rows_and_weights(self):
        layer = FeedForward().eval()
        weights = dict(layer.named_parameters())
        x = torch.arange(8 * 7 * 8, dtype=torch.float32).view(8, 7, 8).transpose(0, 1)
        before = x.clone()
        expected = layer.net(x)
        _tile_feed_forward(layer)
        self.assertIsInstance(layer.net, _TiledFeedForward)
        self.assertFalse(layer.net.training)
        self.assertEqual(weights.keys(), dict(layer.named_parameters()).keys())
        for key, param in layer.named_parameters():
            self.assertIs(weights[key], param)
        shapes = []
        layer.net[1].register_forward_pre_hook(lambda _, args: shapes.append(args[0].shape))
        # 模擬較大的每元素位元組數，測試不需要配置數百 MiB。
        with torch.inference_mode(), patch.object(x, "element_size", return_value=1024 ** 2):
            actual = layer.net(x)
        self.assertEqual(shapes, [(14, 8)] * 4)
        # CPU 矩陣乘法會隨列數選用不同核心，允許少量 float32 捨入誤差。
        torch.testing.assert_close(actual, expected, rtol=0, atol=4 * torch.finfo(x.dtype).eps)
        torch.testing.assert_close(x, before, rtol=0, atol=0)

    def test_exact_row_order_and_tail(self):
        layer = FeedForward().eval()
        # 每列只選一個值，避免點積的捨入差異，嚴格核對不等長的尾段。
        with torch.no_grad():
            for linear in (layer.net[1], layer.net[4]):
                nn.init.eye_(linear.weight)
                linear.bias.zero_()
        x = torch.eye(8)[torch.arange(35) % 8].view(7, 5, 8).transpose(0, 1)
        with torch.inference_mode():
            expected = layer.net(x)
            _tile_feed_forward(layer)
            with patch.object(x, "element_size", return_value=1024 ** 2):
                actual = layer.net(x)
        torch.testing.assert_close(actual, expected, rtol=0, atol=0)

    def test_small_input_is_not_split(self):
        layer = FeedForward().eval()
        _tile_feed_forward(layer)
        current = layer.net
        _tile_feed_forward(layer)
        self.assertIs(current, layer.net)
        shapes = []
        current[1].register_forward_pre_hook(lambda _, args: shapes.append(args[0].shape))
        with torch.inference_mode():
            current(torch.zeros(3, 9, 8))
        self.assertEqual(shapes, [(3, 9, 8)])

    def test_batch_memory_failure_retries_same_audio_in_single_blocks(self):
        # 只模擬第二批的 CUDA 記憶體不足，核對重試沒有跳過或重複疊加任何窗。
        sizes = []

        def fake_net(x):
            sizes.append(len(x))
            if len(sizes) == 2 and len(x) == 2:
                raise torch.cuda.OutOfMemoryError()
            return torch.stack((x, x * .5, -x), dim=1)

        with TemporaryDirectory() as tmp, patch.object(torch.Tensor, "cuda", lambda x: x), \
                patch.object(torch.cuda, "empty_cache") as release:
            job = Path(tmp)
            audio = np.random.default_rng(42).uniform(-.4, .4, (RATE, 2)).astype("f")
            sf.write(job / "input.wav", audio, RATE, subtype="FLOAT")
            separate(job, fake_net, 16384, 8192, 2)
            release.assert_called_once()
            self.assertEqual(sizes[:3], [2, 2, 1])
            self.assertTrue(all(n == 1 for n in sizes[2:]))
            names = ("lead.wav", "backing.wav", "music.wav", "vocals.wav")
            expected = [sf.read(job / name, dtype="float32")[0] for name in names]
            sizes.clear()
            separate(job, fake_net, 16384, 8192, 1)
            for name, data in zip(names, expected):
                np.testing.assert_array_equal(data, sf.read(job / name, dtype="float32")[0])

    def test_short_clip_pads_only_model_input_and_keeps_original_frame_count(self):
        with TemporaryDirectory() as tmp, patch.object(torch.Tensor, "cuda", lambda x: x):
            job = Path(tmp)
            sf.write(job / "input.wav", np.zeros((480, 2), dtype="f"), RATE, subtype="FLOAT")
            separate(job, lambda x: torch.stack((x, x, x), dim=1), 16384, 8192, 2)
            self.assertEqual((job / "frames").read_text(), "480")
            self.assertEqual(sf.info(job / "vocals.wav").frames, 44100)

    def test_unrecognized_structure_stays_untouched(self):
        layer = FeedForward().eval()
        layer.net[0] = nn.Softmax(dim=1)
        previous = layer.net
        _tile_feed_forward(layer)
        self.assertIs(layer.net, previous)


if __name__ == "__main__":
    unittest.main()
