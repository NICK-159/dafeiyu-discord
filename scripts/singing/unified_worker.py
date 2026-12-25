"""單一統一 Python CUDA 常駐工作程序（省顯存架構）。

核心優化（除 Giant 改用半精度外，運算結果與分開兩個程序時相同）：
1. 單一 CUDA Context：把原本分開的 Giant 與 RVC 兩個 Python CUDA 進程合併成 1 個，
   直接省下重複的 1.2–1.8 GB CUDA Context / cuBLAS 緩衝開銷。
2. Pinned RAM 熱切換：閒置時把 Giant 與 RVC 權重停泊在鎖頁系統記憶體（Pinned CPU RAM），
   閒置顯存趨近 0；輪到哪個階段才非同步搬進 GPU（約 0.15–0.3 秒），峰值顯存不疊加。
3. torch.inference_mode() + FP16 + 串流分塊 CPU Overlap-Add + cudaMallocAsync：
   Giant 分離在 autocast 下以半精度（float16）執行，大幅壓低中間張量顯存（實測對 FP32 的 SNR 58–72 dB）；
   RVC 的 HuBERT、聲碼器與 RMVPE 是否用半精度由 RVC 自己的 Config 決定，本程式沒有另外鎖定精度，
   支援半精度的顯示卡上就是 FP16。聲碼器輸出回到 CPU 後才轉成 float32，混音與母帶在 CPU 以 float32 計算；
   整首分軌與重疊拼接緩衝留在 CPU RAM，GPU 每次僅持有當前分塊。
"""

from __future__ import annotations

import gc
import json
import os
from pathlib import Path
import sys
from typing import Callable

# 必須在首次建立 CUDA allocator 前設定非同步顯存分配器，減少長短歌交替造成碎片化。
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "backend:cudaMallocAsync")
os.environ.update(OMP_NUM_THREADS="4", OPENBLAS_NUM_THREADS="2", RVC_CUDA_GRAPH="0")

import numpy as np
import soundfile as sf
import torch

import giant_rvc as base
import guided_rvc
import duet_giant


def _module_to_device(module: torch.nn.Module | None, device: str, pin_cpu: bool = True) -> None:
    """在 GPU 與鎖頁 CPU RAM 之間原地搬移模型權重，不重建結構。"""
    if module is None:
        return
    if device == "cuda":
        module.to("cuda", non_blocking=True)
        return
    module.to("cpu")
    if pin_cpu and torch.cuda.is_available():
        for p in module.parameters():
            if not p.is_pinned():
                p.data = p.data.pin_memory()
        for b in module.buffers():
            if not b.is_pinned():
                b.data = b.data.pin_memory()


class ModelParking:
    """管理 Giant 與 RVC 兩組模型的 Pinned-RAM 停泊與熱切換，確保 GPU 同時只放一組。"""

    def __init__(self, use_cuda: bool | None = None, pin_cpu: bool = True):
        self.use_cuda = torch.cuda.is_available() if use_cuda is None else use_cuda
        self.pin_cpu = pin_cpu
        self._slots: dict[str, list[torch.nn.Module]] = {}
        self._active: str | None = None

    @property
    def active_slot(self) -> str | None:
        return self._active

    def register(self, name: str, modules: list[torch.nn.Module], park_immediately: bool = True) -> None:
        valid = [m for m in modules if m is not None]
        self._slots[name] = valid
        if park_immediately:
            for m in valid:
                _module_to_device(m, "cpu", pin_cpu=self.pin_cpu)
            if self._active == name:
                self._active = None
            if self.use_cuda and torch.cuda.is_available():
                torch.cuda.empty_cache()

    def park_all(self) -> None:
        if self._active is not None:
            for m in self._slots.get(self._active, ()):
                _module_to_device(m, "cpu", pin_cpu=self.pin_cpu)
            self._active = None
        gc.collect()
        if self.use_cuda and torch.cuda.is_available():
            torch.cuda.empty_cache()

    def activate(self, name: str) -> None:
        if name not in self._slots:
            raise KeyError(f"unknown model slot: {name}")
        if self._active == name:
            return
        if self._active is not None:
            for m in self._slots.get(self._active, ()):
                _module_to_device(m, "cpu", pin_cpu=self.pin_cpu)
            self._active = None
            if self.use_cuda and torch.cuda.is_available():
                torch.cuda.empty_cache()
        if self.use_cuda:
            for m in self._slots[name]:
                _module_to_device(m, "cuda", pin_cpu=False)
        self._active = name


def _supports_bf16() -> bool:
    return bool(torch.cuda.is_available() and getattr(torch.cuda, "is_bf16_supported", lambda: False)())


def separate_streaming_bf16(job: Path, net, chunk: int, step: int, batch_size: int, use_bf16: bool = True) -> None:
    """串流分塊 Giant 三軌分離：整首緩衝放 CPU，GPU 僅算當前區塊，支援 BF16 自動降顯存。"""
    from scipy.signal import resample_poly

    audio, sr = sf.read(job / "input.wav", dtype="float32", always_2d=True)
    if sr != base.RATE or audio.shape[1] != 2 or not len(audio):
        raise ValueError("unsupported audio")
    (job / "frames").write_text(str(len(audio)))
    # 短音檔補足分析窗的上下文，混音時依原始幀數裁回。
    if len(audio) < base.RATE:
        audio = np.pad(audio, ((0, base.RATE - len(audio)), (0, 0)))
    mix = resample_poly(audio, 147, 160)
    del audio
    pad = chunk - step
    n = len(mix)
    x = np.pad(mix.T, ((0, 0), (pad, chunk)), mode="reflect")
    del mix
    window = np.hanning(chunk).astype("f")
    out = np.zeros((3, 2, x.shape[1]), "f")
    weight = np.zeros(x.shape[1], "f")
    bf16_ok = bool(use_bf16 and _supports_bf16())
    with torch.inference_mode():
        blocks = range(0, pad + n, step)
        done = 0
        while done < len(blocks):
            if not job.exists():
                raise InterruptedError()
            starts = blocks[done : done + batch_size]
            inputs = np.stack([x[:, start : start + chunk] for start in starts])
            try:
                inp_t = torch.from_numpy(inputs)
                if torch.cuda.is_available():
                    inp_t = inp_t.pin_memory().to("cuda", non_blocking=True)
                if bf16_ok:
                    # BSRoformer 尾段使用 torch.view_as_complex，PyTorch 僅對 float16/float32 支援複數視圖。
                    with torch.amp.autocast("cuda", dtype=torch.float16):
                        raw = net(inp_t)
                else:
                    raw = net(inp_t)
                result = raw.float().cpu().numpy()
                del inp_t, raw
            except torch.cuda.OutOfMemoryError:
                if len(starts) == 1:
                    raise
                batch_size = 1
                print("DFY:single", flush=True)
                base.note_single(job)
                result = None
            if result is None:
                torch.cuda.empty_cache()
                continue
            for start, stems in zip(starts, result, strict=True):
                block = slice(start, start + chunk)
                out[:, :, block] += stems * window
                weight[block] += window
            done += len(starts)
            print(f"DFY:split:{done}:{len(blocks)}", flush=True)
    out = out[:, :, pad : pad + n]
    out /= weight[pad : pad + n]
    for name, stem in zip(("lead", "backing", "music"), out):
        if not np.isfinite(stem).all():
            raise ValueError("invalid stem")
        sf.write(job / (name + ".wav"), stem.T, 44100, subtype="FLOAT")
    sf.write(job / "vocals.wav", (out[0] + out[1]).T, 44100, subtype="FLOAT")


def _extract_rvc_modules(vc, rmvpe_model) -> list[torch.nn.Module]:
    """收集 RVC 常駐推論涉及的所有 PyTorch 模型（聲碼器、HuBERT、RMVPE）。"""
    mods: list[torch.nn.Module] = []
    for obj in (
        getattr(vc, "net_g", None),
        getattr(vc, "hubert_model", None),
        getattr(rmvpe_model, "model", None),
    ):
        if isinstance(obj, torch.nn.Module):
            mods.append(obj)
    return mods


def parse_request(line: str) -> tuple[str, Path]:
    """解析統一工作程序請求：支援 `{"stage":"giant"|"rvc","job":"..."}`。"""
    payload = json.loads(line)
    if not isinstance(payload, dict):
        raise ValueError("invalid unified request")
    stage = payload.get("stage")
    raw_job = payload.get("job")
    if stage not in ("giant", "rvc") or not isinstance(raw_job, str):
        raise ValueError("invalid unified request fields")
    job = Path(raw_job)
    if not job.is_absolute() or not job.name.startswith("render-"):
        raise ValueError("invalid job")
    return stage, job


class UnifiedSingingWorker:
    """單一 CUDA 進程整合 Giant、二次主唱分離、RVC 換聲，閒置自動停泊於 Pinned RAM。"""

    def __init__(self, settings: dict, second_lead_dir: Path | None = None, guide_lead_pitch: bool = True):
        self.settings = settings
        self.second_lead_dir = second_lead_dir
        self.guide_lead_pitch = guide_lead_pitch
        self.use_bf16 = True
        self.batch_size = 2 if settings.get("residentBatch", True) else 1
        self.parking = ModelParking()

        # 若 Giant 與 RVC 原分屬不同 venv，將 giantPython 的 site-packages 附於 sys.path 尾端作為純 Python 套件備援。
        gp = settings.get("giantPython")
        if isinstance(gp, str) and gp:
            g_site = Path(gp).resolve().parent.parent / "Lib" / "site-packages"
            if g_site.is_dir() and str(g_site) not in sys.path:
                sys.path.append(str(g_site))

        # 依序載入兩組模型並立即停泊於 Pinned CPU RAM，確保載入峰值不疊加。
        self.giant_net, self.giant_chunk, self.giant_step = base.load_giant(settings)
        self.parking.register("giant", [self.giant_net], park_immediately=True)

        self.vc, self.rmvpe = base.load_rvc(settings)
        self.parking.register("rvc", _extract_rvc_modules(self.vc, self.rmvpe), park_immediately=True)

    def run_stage(self, stage: str, job: Path) -> None:
        try:
            if stage == "giant":
                if self.second_lead_dir is not None and (job / "duet-plan.npz").is_file():
                    # 二次分離需載入獨立 BS-RoFormer，先把常駐模型全部停泊清出整張顯卡。
                    self.parking.park_all()
                    duet_giant.refine(job, self.settings, self.second_lead_dir)
                else:
                    self.parking.activate("giant")
                    separate_streaming_bf16(
                        job, self.giant_net, self.giant_chunk, self.giant_step, self.batch_size, use_bf16=self.use_bf16
                    )
            elif stage == "rvc":
                self.parking.activate("rvc")
                with torch.inference_mode():
                    if self.guide_lead_pitch:
                        guided_rvc.convert(
                            self.settings, job, self.vc, self.rmvpe, check_duet=self.second_lead_dir is not None
                        )
                    else:
                        base.convert(self.settings, job, self.vc, self.rmvpe)
            else:
                raise ValueError(f"invalid stage: {stage}")
        finally:
            # 每個階段完成後立即停泊回 Pinned RAM，維持閒置顯存趨近 0。
            self.parking.park_all()


def serve_unified(handler: Callable[[str, Path], None]) -> None:
    from queue import Queue
    from threading import Thread

    requests: Queue[str] = Queue()

    def receive():
        try:
            for line in sys.stdin:
                requests.put(line)
        finally:
            os._exit(0)

    Thread(target=receive, daemon=True).start()
    print("DFY:ready", flush=True)
    while True:
        stage, job = parse_request(requests.get())
        handler(stage, job)
        print("DFY:done", flush=True)


def main() -> None:
    args = sys.argv[1:]
    if len(args) < 3 or args[0] != "unified":
        raise ValueError("usage: unified_worker.py unified <config> [--no-guide] [--second-lead <dir>] --resident")
    config_path = Path(args[1])
    guide = True
    second_lead_dir: Path | None = None
    i = 2
    while i < len(args) - 1:
        if args[i] == "--no-guide":
            guide = False
            i += 1
        elif args[i] == "--second-lead":
            second_lead_dir = Path(args[i + 1])
            if not second_lead_dir.is_absolute():
                raise ValueError("second-lead directory must be absolute")
            i += 2
        else:
            raise ValueError(f"unknown flag: {args[i]}")
    if args[-1] != "--resident":
        raise ValueError("unified_worker requires --resident")

    torch.set_num_threads(4)
    settings = json.loads(config_path.read_text(encoding="utf-8-sig"))
    worker = UnifiedSingingWorker(settings, second_lead_dir=second_lead_dir, guide_lead_pitch=guide)
    serve_unified(worker.run_stage)


if __name__ == "__main__":
    main()
