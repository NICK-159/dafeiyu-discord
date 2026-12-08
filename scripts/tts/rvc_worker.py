"""常駐 RVC v2 聲線轉換 Worker（透過 stdin/stdout NDJSON 與 Node 通訊）。

直接將轉換結果重採樣為 Discord 所需的 48kHz / stereo / 16-bit LE PCM，省去額外 ffmpeg 轉碼。
協議輸出獨佔原始 stdout；模型日誌全部導向 stderr。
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
    parser = argparse.ArgumentParser(description="Persistent RVC v2 Voice Conversion Worker")
    parser.add_argument("--repo", required=True, help="RVC repo directory")
    parser.add_argument("--model", required=True, help="RVC .pth model path")
    parser.add_argument("--index", default="", help="RVC .index path (optional)")
    parser.add_argument("--speaker-id", type=int, default=0)
    parser.add_argument("--index-rate", type=float, default=0.25)
    parser.add_argument("--f0-method", default="rmvpe")
    parser.add_argument("--rms-mix-rate", type=float, default=0.25)
    parser.add_argument("--protect", type=float, default=0.33)
    parser.add_argument("--seed", type=int, default=42)
    return parser.parse_args()


def to_pcm48k_stereo_bytes(audio_f32, src_sr: int) -> bytes:
    import numpy as np
    from scipy.signal import resample_poly

    mono = np.asarray(audio_f32, dtype=np.float32)
    if mono.ndim > 1:
        mono = mono.mean(axis=1)
    if src_sr != 48000:
        g = math.gcd(int(src_sr), 48000)
        up = 48000 // g
        down = int(src_sr) // g
        mono = resample_poly(mono, up, down).astype(np.float32)
    peak = float(np.max(np.abs(mono))) if mono.size > 0 else 0.0
    if peak > 0.98:
        mono = mono * (0.95 / peak)
    mono_i16 = np.clip(np.round(mono * 32767.0), -32768, 32767).astype("<i2")
    stereo_i16 = np.repeat(mono_i16[:, None], 2, axis=1).reshape(-1)
    return stereo_i16.tobytes()


def main() -> int:
    args = parse_args()
    rvc_repo = Path(args.repo).resolve()
    model_path = Path(args.model).resolve()
    index_path = str(Path(args.index).resolve()) if args.index.strip() else ""

    os.environ["RVC_CUDA_GRAPH"] = "0"
    os.environ.setdefault("OMP_NUM_THREADS", "4")
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "4")
    os.environ["weight_root"] = str(model_path.parent)
    os.environ["index_root"] = str(rvc_repo / "logs")
    os.environ["outside_index_root"] = str(rvc_repo / "assets/indices")
    os.environ["rmvpe_root"] = str(rvc_repo / "assets/rmvpe")

    os.chdir(rvc_repo)
    sys.path.insert(0, str(rvc_repo))
    # Config() 會解析 sys.argv，重置為僅保留腳本名避免 argparse 衝突。
    sys.argv = [sys.argv[0]]

    load_start = time.perf_counter()
    import numpy as np
    import soundfile as sf
    import torch
    from configs.config import Config
    from infer.vc.modules import VC

    if torch.cuda.is_available():
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True

    vc = VC(Config())
    vc.get_vc(model_path.name)

    # 利用與 Fish Speech 平行載入的空檔預熱 HuBERT 與 RMVPE，避免首句推論多等 ~4 秒懶載入。
    import tempfile

    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp_wav:
        warmup_wav = tmp_wav.name
    try:
        t_axis = np.linspace(0.0, 0.35, int(44100 * 0.35), endpoint=False, dtype=np.float32)
        warmup_wave = (0.05 * np.sin(2.0 * np.pi * 260.0 * t_axis)).astype(np.float32)
        sf.write(warmup_wav, warmup_wave, 44100)
        vc.vc_single(
            args.speaker_id,
            warmup_wav,
            0,
            args.f0_method,
            index_path,
            args.index_rate,
            0,
            args.rms_mix_rate,
            args.protect,
        )
    except Exception:
        # 預熱失敗不阻斷啟動，留待首次請求時載入。
        pass
    finally:
        try:
            Path(warmup_wav).unlink(missing_ok=True)
        except Exception:
            pass

    load_seconds = time.perf_counter() - load_start
    vram_mb = (
        round(torch.cuda.memory_allocated() / (1024 * 1024), 1)
        if torch.cuda.is_available()
        else 0.0
    )
    send_msg(
        {
            "type": "ready",
            "worker": "rvc",
            "device": "cuda" if torch.cuda.is_available() else "cpu",
            "loadSeconds": round(load_seconds, 3),
            "vramAllocatedMb": vram_mb,
        }
    )

    task_queue: queue.Queue[dict | None] = queue.Queue()
    cancelled_ids: set[str] = set()
    cancel_lock = threading.Lock()

    def mark_cancelled(req_id: str) -> None:
        if req_id:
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
        if req.get("cmd") != "convert":
            send_msg({"id": req_id, "ok": False, "error": f"unknown cmd: {req.get('cmd')}"})
            continue

        if is_cancelled(req_id):
            clear_cancelled(req_id)
            send_msg({"id": req_id, "ok": False, "cancelled": True, "error": "cancelled"})
            continue

        input_wav = str(req.get("inputWav") or "").strip()
        output_pcm = str(req.get("outputPcm") or "").strip()
        output_wav = str(req.get("outputWav") or "").strip()
        pitch = int(req.get("pitch", 0))
        seed = int(req.get("seed", args.seed))
        index_rate = float(req.get("indexRate", args.index_rate))
        rms_mix_rate = float(req.get("rmsMixRate", args.rms_mix_rate))
        protect = float(req.get("protect", args.protect))

        if not input_wav or (not output_pcm and not output_wav):
            send_msg({"id": req_id, "ok": False, "error": "missing inputWav or output path"})
            continue

        t0 = time.perf_counter()
        try:
            torch.manual_seed(seed)
            if torch.cuda.is_available():
                torch.cuda.manual_seed_all(seed)

            status, result = vc.vc_single(
                args.speaker_id,
                input_wav,
                pitch,
                args.f0_method,
                index_path,
                index_rate,
                0,
                rms_mix_rate,
                protect,
            )
            if not result or result[0] is None or result[1] is None:
                raise RuntimeError(f"RVC 轉換失敗：{status}")

            sr, audio = result
            arr = np.asarray(audio)
            if np.issubdtype(arr.dtype, np.integer):
                arr = arr.astype(np.float32) / 32768.0
            else:
                arr = arr.astype(np.float32)

            if not np.isfinite(arr).all() or float(np.max(np.abs(arr))) < 1e-4:
                raise RuntimeError("RVC 產出無效或靜音音訊")

            if is_cancelled(req_id):
                send_msg({"id": req_id, "ok": False, "cancelled": True, "error": "cancelled"})
                continue

            if output_wav:
                sf.write(output_wav, arr, int(sr))
            if output_pcm:
                Path(output_pcm).write_bytes(to_pcm48k_stereo_bytes(arr, int(sr)))

            elapsed = time.perf_counter() - t0
            send_msg(
                {
                    "id": req_id,
                    "ok": True,
                    "sampleRate": int(sr),
                    "audioSeconds": round(len(arr) / float(sr), 3),
                    "elapsedSeconds": round(elapsed, 3),
                    "vramAllocatedMb": round(torch.cuda.memory_allocated() / (1024 * 1024), 1)
                    if torch.cuda.is_available()
                    else 0.0,
                }
            )
        except Exception as exc:
            send_msg({"id": req_id, "ok": False, "error": str(exc)})
        finally:
            clear_cancelled(req_id)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
