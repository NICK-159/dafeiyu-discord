"""僅在本行程內修正中文輕聲「的」後的候選句內停頓。"""

PUNCT = {",", ".", "!", "?", "…", "-", "SP", "SP2", "SP3", "UNK"}


def find_pause_cuts(am, phones, languages):
    if len(languages) != len(phones) or any(i < 0 or i >= len(phones) for i in am):
        return []
    blank = {i for i, p in enumerate(phones) if p in PUNCT}
    cuts = []
    f = 0
    while f < len(am):
        if am[f] not in blank:
            f += 1
            continue
        start = f
        while f < len(am) and am[f] in blank:
            f += 1
        if start == 0 or f == len(am) or f - start < 6:
            continue
        right = [am[i] for i in range(f, min(len(am), f + 8)) if am[i] not in blank][:3]
        if not right:
            continue
        pr = sorted(right)[len(right) // 2]
        left = [am[i] for i in range(max(0, start - 8), start) if am[i] not in blank and am[i] <= pr]
        if not left:
            continue
        pl = left[-1]
        if pr < pl or any(i in blank for i in range(pl + 1, pr)):
            continue
        if any(languages[i] != 'zh' for i in range(pl, pr + 1)):
            continue
        is_de = (phones[pl] == 'e5' and pl > 0 and phones[pl - 1] == 'd') or (
            phones[pl] == 'd' and pl + 1 < len(phones) and phones[pl + 1] == 'e5')
        if is_de:
            cuts.append((start, f))
    return cuts


def install_pause_repair(tts, state, symbols, torch, warn):
    original = tts.vits_model.decode

    def decode(codes, text, refer, *args, **kwargs):
        output = original(codes, text, refer, *args, **kwargs)
        initial_output = output
        # 僅支援實測的單句／單批次形狀；其他版本或無注意力時保留原輸出。
        if not state.get('enabled') or codes.ndim != 3 or codes.shape[:2] != (1, 1) or text.ndim != 2 or text.shape[0] != 1:
            return output
        try:
            ids = tuple(text.detach().reshape(-1).cpu().tolist())
            phones = [symbols[i] for i in ids]
            languages = state.get('languages', {}).get(ids)
            if languages is None:
                languages = [state.get('lang')] * len(phones) if not state.get('spans') else []
            if 'zh' not in languages or not any(phones[i:i + 2] == ['d', 'e5'] for i in range(len(phones) - 1)):
                return output
            for _ in range(3):
                attn = tts.vits_model.enc_p.mrte.cross_attention.attn
                if attn is None or attn.ndim != 4 or attn.shape[0] != 1 or attn.shape[-1] != len(phones) or attn.shape[-2] != codes.numel() * 2:
                    break
                am = attn.detach().float().mean(1)[0].argmax(1).cpu().tolist()
                cuts = find_pause_cuts(am, phones, languages)
                flat = codes.reshape(-1)
                mask = torch.ones(flat.shape[0], dtype=torch.bool, device=flat.device)
                for start, end in cuts:
                    # 一個語意代碼對應兩個注意力音框，保留一個代碼作為過渡。
                    begin, stop = (start + 1) // 2 + 1, end // 2
                    if 0 <= begin < stop <= len(flat):
                        mask[begin:stop] = False
                if bool(mask.all()) or not bool(mask.any()):
                    break
                codes = flat[mask].reshape(1, 1, -1)
                output = original(codes, text, refer, *args, **kwargs)
        except Exception:
            # 修正失敗時保留第一次已成功的音訊，避免額外解碼或回傳半成品。
            warn('句內停頓修正略過：模型內部結構或解碼不相容')
            return initial_output
        return output

    tts.vits_model.decode = decode
