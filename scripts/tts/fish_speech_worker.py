"""常駐 Fish Speech 1.5 語音合成 Worker（透過 stdin/stdout NDJSON 與 Node 通訊）。

協議輸出獨佔原始 stdout；模型日誌與進度全部導向 stderr，避免污染 JSON 訊息。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import queue
import sys
import threading
import time
from pathlib import Path

# 在載入任何第三方套件前先鎖住協議輸出通道並強制 UTF-8（避免 Windows CP950 造成中文／日文亂碼）。
if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
PROTO_OUT = sys.stdout
sys.stdout = sys.stderr
PROTO_LOCK = threading.Lock()


def send_msg(payload: dict) -> None:
    line = json.dumps(payload, ensure_ascii=True)
    with PROTO_LOCK:
        PROTO_OUT.write(line + "\n")
        PROTO_OUT.flush()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Persistent Fish Speech 1.5 TTS Worker")
    parser.add_argument("--repo", required=True, help="Fish Speech repo directory")
    parser.add_argument("--checkpoint", required=True, help="Fish Speech checkpoint directory")
    parser.add_argument("--ref-audio", required=True, help="Reference WAV path")
    parser.add_argument("--ref-text-file", required=True, help="UTF-8 reference transcript file")
    parser.add_argument("--device", default="cuda", help="cuda or cpu")
    parser.add_argument("--seed", type=int, default=42, help="Random seed")
    parser.add_argument(
        "--compile",
        action="store_true",
        help="以 torch.compile 加速逐 token 解碼（僅 CUDA；失敗自動退回未編譯）",
    )
    return parser.parse_args()


def estimate_max_new_tokens(text: str, explicit_max: int | None) -> int:
    if explicit_max is not None and explicit_max > 0:
        return min(600, max(64, int(explicit_max)))
    # Fish Speech VQGAN 為 21Hz（每秒 21 semantic tokens）；依文字長度估計充裕上限，避免偶發跑飛。
    cjk_chars = sum(1 for ch in text if "\u3040" <= ch <= "\u9fff")
    latin_words = len([w for w in text.split() if any(c.isascii() and c.isalpha() for c in w)])
    est_seconds = max(2.0, cjk_chars * 0.28 + latin_words * 0.45 + 1.8)
    est_tokens = int(math.ceil(est_seconds * 24)) + 48
    return min(400, max(120, est_tokens))


def main() -> int:
    args = parse_args()
    repo = Path(args.repo).resolve()
    checkpoint = Path(args.checkpoint).resolve()
    ref_audio = Path(args.ref_audio).resolve()
    ref_text_file = Path(args.ref_text_file).resolve()

    os.environ.setdefault("OMP_NUM_THREADS", "4")
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "4")
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TQDM_DISABLE"] = "1"

    os.chdir(repo)
    sys.path.insert(0, str(repo))

    load_start = time.perf_counter()
    import numpy as np
    import soundfile as sf
    import torch
    import torchaudio
    from fish_speech.models.text2semantic.inference import generate_long, load_model
    from fish_speech.models.vqgan.inference import load_model as load_decoder

    torch.set_num_threads(4)
    device = args.device
    if device == "cuda" and not torch.cuda.is_available():
        device = "cpu"
    if device == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True

    dtype = torch.bfloat16 if device == "cuda" else torch.float32
    model, decode_one_token = load_model(checkpoint, device, dtype, compile=False)
    with torch.device(device):
        model.setup_caches(
            max_batch_size=1,
            max_seq_len=model.config.max_seq_len,
            dtype=next(model.parameters()).dtype,
        )

    # 可選：以 torch.compile 編譯逐 token 解碼函式（僅 CUDA）。保留 eager 版本供編譯或執行失敗時退回。
    # 不使用 Fish 內建的 compile=True：其輸出在 CUDA Graphs 下會被下一步覆寫，
    # 需自行於每步標記 step 開始並 clone 回傳值。實際編譯發生在下方預熱的第一次呼叫。
    eager_decode_one_token = decode_one_token
    compiled_active = False
    if args.compile and device == "cuda":
        try:
            compiled_core = torch.compile(
                eager_decode_one_token,
                fullgraph=True,
                backend="inductor",
                mode="reduce-overhead",
            )

            def compiled_decode_one_token(*d_args, **d_kwargs):
                torch.compiler.cudagraph_mark_step_begin()
                return compiled_core(*d_args, **d_kwargs).clone()

            decode_one_token = compiled_decode_one_token
            compiled_active = True
        except Exception as exc:
            print(f"[fish-speech] torch.compile 初始化失敗，改用未編譯模式：{exc}", file=sys.stderr, flush=True)
    elif args.compile:
        print("[fish-speech] 非 CUDA 裝置，略過 torch.compile", file=sys.stderr, flush=True)

    def fall_back_to_eager(reason: str) -> None:
        """永久切回未編譯的解碼函式（編譯或編譯版推論失敗時使用）。"""
        nonlocal decode_one_token, compiled_active
        brief = " ".join(reason.split())[:300]
        print(f"[fish-speech] 編譯版解碼失敗，退回未編譯模式：{brief}", file=sys.stderr, flush=True)
        decode_one_token = eager_decode_one_token
        compiled_active = False
        try:
            torch._dynamo.reset()
        except Exception as exc:
            print(f"[fish-speech] 重設 torch.compile 狀態失敗（忽略）：{exc}", file=sys.stderr, flush=True)

    vq_ckpt = checkpoint / "firefly-gan-vq-fsq-8x1024-21hz-generator.pth"
    decoder = load_decoder("firefly_gan_vq", vq_ckpt, device=device)

    # 即時編碼參考音訊為 VQGAN semantic tokens，不依賴額外 .npy 快取檔。
    ref_text = ref_text_file.read_text(encoding="utf8").strip()
    audio_np, ref_sr = sf.read(str(ref_audio), dtype="float32")
    if audio_np.ndim > 1:
        audio_np = audio_np.mean(axis=1)
    ref_tensor = torch.from_numpy(np.ascontiguousarray(audio_np)).unsqueeze(0)
    target_sr = int(decoder.spec_transform.sample_rate)
    if ref_sr != target_sr:
        ref_tensor = torchaudio.functional.resample(ref_tensor, ref_sr, target_sr)
    with torch.inference_mode():
        audios = ref_tensor[None].to(device)
        audio_lengths = torch.tensor([audios.shape[2]], device=device, dtype=torch.long)
        prompt_tokens = decoder.encode(audios, audio_lengths)[0][0].detach()

    class _GenerationCancelled(Exception):
        pass

    def run_inference(text, seed, max_new_tokens, decode_fn, should_cancel=None):
        """完整推論（語音碼生成＋解碼）；正式請求與預熱共用同一組取樣參數。"""

        def check_cancel() -> None:
            if should_cancel is not None and should_cancel():
                raise _GenerationCancelled()

        with torch.inference_mode():
            torch.manual_seed(seed)
            if device == "cuda":
                torch.cuda.manual_seed(seed)

            chunks = []
            for response in generate_long(
                model=model,
                device=device,
                decode_one_token=decode_fn,
                text=text,
                num_samples=1,
                max_new_tokens=max_new_tokens,
                top_p=0.7,
                repetition_penalty=1.2,
                temperature=0.7,
                compile=False,
                iterative_prompt=False,
                chunk_length=150,
                prompt_text=[ref_text],
                prompt_tokens=[prompt_tokens],
            ):
                check_cancel()
                if response.action == "sample":
                    chunks.append(response.codes)

            check_cancel()

            if not chunks:
                raise RuntimeError("Fish Speech 未產生任何語音編碼")

            codes = torch.cat(chunks, dim=1)
            lengths = torch.tensor([codes.shape[1]], device=device)
            audio, _ = decoder.decode(indices=codes[None].long(), feature_lengths=lengths)
            return audio[0, 0].float().cpu().numpy()

    # ready 前先跑一次完整推論預熱（僅 CUDA；CPU 後備時略過以免撞啟動逾時）。結果丟棄，失敗不阻斷 ready。
    # 啟用 --compile 時編譯在此觸發並驗證；編譯版預熱失敗則退回未編譯並重跑一次預熱。
    warmup_seconds = 0.0
    if device == "cuda":
        warmup_start = time.perf_counter()
        warmup_text = "你好，今天天气真不错。"
        try:
            try:
                run_inference(warmup_text, args.seed, 64, decode_one_token)
            except Exception as exc:
                if not compiled_active:
                    raise
                fall_back_to_eager(str(exc))
                run_inference(warmup_text, args.seed, 64, decode_one_token)
            warmup_seconds = time.perf_counter() - warmup_start
        except Exception as exc:
            print(f"[fish-speech] 預熱推論失敗（不影響就緒）：{exc}", file=sys.stderr, flush=True)

    load_seconds = time.perf_counter() - load_start
    vram_mb = (
        round(torch.cuda.memory_allocated() / (1024 * 1024), 1) if device == "cuda" else 0.0
    )
    send_msg(
        {
            "type": "ready",
            "worker": "fish-speech",
            "device": device,
            "sampleRate": target_sr,
            "loadSeconds": round(load_seconds, 3),
            "warmupSeconds": round(warmup_seconds, 3),
            "compiled": compiled_active,
            "vramAllocatedMb": vram_mb,
        }
    )

    task_queue: queue.Queue[dict | None] = queue.Queue()
    cancelled_ids: set[str] = set()
    cancel_lock = threading.Lock()
    active_id_box = {"id": ""}

    def mark_cancelled(req_id: str) -> None:
        if not req_id:
            return
        with cancel_lock:
            cancelled_ids.add(req_id)

    def is_cancelled(req_id: str) -> bool:
        with cancel_lock:
            return req_id in cancelled_ids

    def clear_cancelled(req_id: str) -> None:
        with cancel_lock:
            cancelled_ids.discard(req_id)

    def reader_loop() -> None:
        try:
            for raw_line in sys.stdin:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                cmd = msg.get("cmd")
                if cmd == "shutdown":
                    mark_cancelled(active_id_box["id"])
                    task_queue.put(None)
                    return
                if cmd == "cancel":
                    mark_cancelled(str(msg.get("id") or ""))
                    continue
                if cmd == "ping":
                    send_msg({"id": msg.get("id"), "ok": True, "pong": True})
                    continue
                task_queue.put(msg)
        finally:
            task_queue.put(None)

    threading.Thread(target=reader_loop, daemon=True).start()

    while True:
        req = task_queue.get()
        if req is None:
            break
        req_id = str(req.get("id") or "")
        if req.get("cmd") != "synthesize":
            send_msg({"id": req_id, "ok": False, "error": f"unknown cmd: {req.get('cmd')}"})
            continue

        if is_cancelled(req_id):
            clear_cancelled(req_id)
            send_msg({"id": req_id, "ok": False, "cancelled": True, "error": "cancelled"})
            continue

        text = str(req.get("text") or "").strip()
        output_wav = str(req.get("outputWav") or "").strip()
        output_pcm = str(req.get("outputPcm") or "").strip()
        seed = int(req.get("seed", args.seed))
        max_new_tokens = estimate_max_new_tokens(text, req.get("maxNewTokens"))
        if not text or (not output_wav and not output_pcm):
            send_msg({"id": req_id, "ok": False, "error": "missing text or output path"})
            continue

        active_id_box["id"] = req_id
        t0 = time.perf_counter()

        def cancellable_decode(*d_args, **d_kwargs):
            if is_cancelled(req_id):
                raise _GenerationCancelled()
            return decode_one_token(*d_args, **d_kwargs)

        def run_request():
            return run_inference(
                text,
                seed,
                max_new_tokens,
                cancellable_decode,
                should_cancel=lambda: is_cancelled(req_id),
            )

        try:
            try:
                wav_np = run_request()
            except _GenerationCancelled:
                raise
            except Exception as exc:
                # 編譯版執行期失敗：永久切回未編譯並以 eager 重試一次；重試仍失敗才回報錯誤。
                if not compiled_active:
                    raise
                fall_back_to_eager(str(exc))
                wav_np = run_request()

            if is_cancelled(req_id):
                raise _GenerationCancelled()

            if not np.isfinite(wav_np).all() or float(np.max(np.abs(wav_np))) < 1e-4:
                raise RuntimeError("Fish Speech 產出無效或靜音音訊")

            if output_wav:
                sf.write(output_wav, wav_np, target_sr)

            if output_pcm:
                pcm_tensor = torch.from_numpy(np.ascontiguousarray(wav_np)).unsqueeze(0)
                if target_sr != 48000:
                    pcm_tensor = torchaudio.functional.resample(pcm_tensor, target_sr, 48000)
                mono = pcm_tensor[0].numpy()
                peak = float(np.max(np.abs(mono)))
                if peak > 0.98:
                    mono = mono * (0.95 / peak)
                mono_i16 = np.clip(np.round(mono * 32767.0), -32768, 32767).astype("<i2")
                stereo_i16 = np.repeat(mono_i16[:, None], 2, axis=1).reshape(-1)
                Path(output_pcm).write_bytes(stereo_i16.tobytes())

            elapsed = time.perf_counter() - t0
            duration_sec = len(wav_np) / target_sr
            send_msg(
                {
                    "id": req_id,
                    "ok": True,
                    "sampleRate": target_sr,
                    "audioSeconds": round(duration_sec, 3),
                    "elapsedSeconds": round(elapsed, 3),
                    "vramAllocatedMb": round(torch.cuda.memory_allocated() / (1024 * 1024), 1)
                    if device == "cuda"
                    else 0.0,
                }
            )
        except _GenerationCancelled:
            send_msg({"id": req_id, "ok": False, "cancelled": True, "error": "cancelled"})
        except Exception as exc:
            send_msg({"id": req_id, "ok": False, "error": str(exc)})
        finally:
            active_id_box["id"] = ""
            clear_cancelled(req_id)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
