import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts' / 'tts'))
from gsv_pause_repair import find_pause_cuts, install_pause_repair


class PauseCutsTest(unittest.TestCase):
    phones = ['d', 'e5', 'x', 'ie4', '.']
    am = [0, 1] + [4] * 8 + [2, 2, 2, 3]

    def test_candidate(self):
        self.assertEqual(find_pause_cuts(self.am, self.phones, ['zh'] * 5), [(2, 10)])

    def test_short_and_edges(self):
        for am in [[0, 1] + [4] * 5 + [2, 3], [4] * 8 + [2, 3], [0, 1] + [4] * 8]:
            self.assertEqual(find_pause_cuts(am, self.phones, ['zh'] * 5), [])

    def test_language_boundary(self):
        self.assertEqual(find_pause_cuts(self.am, self.phones, ['zh', 'zh', 'ja', 'ja', 'ja']), [])
        self.assertEqual(find_pause_cuts(self.am, self.phones, []), [])

    def test_punctuation_and_other_syllables(self):
        self.assertEqual(find_pause_cuts([0, 1] + [5] * 8 + [3, 3, 3, 4], ['d', 'e5', ',', 'x', 'ie4', '.'], ['zh'] * 6), [])
        self.assertEqual(find_pause_cuts(self.am, ['d', 'e2', 'x', 'ie4', '.'], ['zh'] * 5), [])
        self.assertEqual(find_pause_cuts([99], self.phones, ['zh'] * 5), [])


try:
    import torch
except ImportError:
    torch = None


@unittest.skipIf(torch is None, '解碼測試需要本機 torch')
class DecodeTest(unittest.TestCase):
    def setup_decoder(self, fail=False):
        from types import SimpleNamespace as NS
        calls = []
        attention = NS(attn=None)
        def decode(codes, text, refer, **kwargs):
            calls.append(codes.clone())
            if fail and len(calls) == 2:
                raise RuntimeError('synthetic decoder failure')
            indices = PauseCutsTest.am if codes.numel() == 7 else [0, 1, 2, 2, 3, 3]
            attention.attn = torch.nn.functional.one_hot(torch.tensor(indices), 5).float()[None, None]
            return codes.clone()
        tts = NS(vits_model=NS(decode=decode, enc_p=NS(mrte=NS(cross_attention=attention))))
        state = {'enabled': True, 'lang': 'zh'}
        warnings = []
        install_pause_repair(tts, state, PauseCutsTest.phones, torch, warnings.append)
        return tts, state, calls, warnings

    def test_redecode_and_disabled(self):
        tts, state, calls, _ = self.setup_decoder()
        codes = torch.arange(7).reshape(1, 1, -1)
        text = torch.arange(5).reshape(1, -1)
        out = tts.vits_model.decode(codes, text, None)
        self.assertEqual(out.flatten().tolist(), [0, 1, 5, 6])
        self.assertEqual(len(calls), 2)
        state['enabled'] = False
        self.assertTrue(torch.equal(tts.vits_model.decode(codes, text, None), codes))

    def test_failure_restores_original_codes(self):
        tts, _, calls, warnings = self.setup_decoder(True)
        codes = torch.arange(7).reshape(1, 1, -1)
        out = tts.vits_model.decode(codes, torch.arange(5).reshape(1, -1), None)
        self.assertTrue(torch.equal(out, codes))
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(warnings), 1)


if __name__ == '__main__':
    unittest.main()
