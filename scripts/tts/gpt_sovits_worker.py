"""常駐 GPT-SoVITS 語音合成 Worker（透過 stdin/stdout NDJSON 與 Node 通訊）。

協議輸出獨佔原始 stdout；模型日誌與進度全部導向 stderr，避免污染 JSON 訊息。

不改動 GPT-SoVITS 的設定檔與讀音詞典（官方程式首次執行時自行產生的快取不在此限，例如日文使用者詞典、多音字詞典快取）：
- 官方 TTS_Config 會在載入權重時改寫 configs/tts_infer.yaml，這裡把它的存檔路徑改指到 --work-dir 下的暫存檔。
- 讀音表（--readings）只在本行程記憶體內套用，不寫回官方的 polyphonic.rep／輕聲詞表／斷詞詞庫。
- 本行程不產生 __pycache__（sys.dont_write_bytecode）。

另有不載入語音模型的音素探測模式，用來驗證讀音表：
    python gpt_sovits_worker.py --repo <GPT-SoVITS repo> [--readings <讀音表>] --probe "垃圾要記得拿去丟"
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import re
import sys
import threading
import time
from pathlib import Path

sys.dont_write_bytecode = True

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

# 請求的語言代碼 → GPT-SoVITS 的 text_lang。一律明確指定語言，不使用官方的 auto 自動切分
# （auto 會把日文後面緊接的中文語氣詞併進日文段而漏念）。
LANG_TO_GSV = {"zh": "all_zh", "ja": "all_ja", "en": "en"}
SUPPORTED_VERSIONS = ("v1", "v2", "v3", "v4", "v2Pro", "v2ProPlus", "v5dev", "v5turbo")
REF_MIN_SECONDS = 3.0
REF_MAX_SECONDS = 10.0

# ready 前的預熱句：每種語言至少一句（含各語言文字前端的首次載入），中文另加一句較長的句子。
WARMUP_ITEMS = (
    ("zh", "你好，今天天氣真不錯。"),
    ("ja", "こんにちは、今日はいい天気ですね。"),
    ("en", "Hello, nice to meet you."),
    ("zh", "等一下出門的時候記得帶把傘，不然淋濕了感冒就不好了，回家之後也要多喝點熱水喔。"),
)

READINGS_FORMAT = "dafeiyu-gsv-readings"
READINGS_KEYS = {
    "format",
    "version",
    "說明",
    "words",
    "chars",
    "standalone",
    "noNeutralTone",
    "rewriteCompounds",
}
STANDALONE_KEYS = {"reading", "onlyIf"}
COMPOUND_LOG_LIMIT = 20
# 以下兩個樣式一律搭配 fullmatch 使用（$ 會放過結尾的換行）。
SYLLABLE_RE = re.compile(r"[a-z]+[1-5]")
# 中日韓統一表意文字（基本區與擴充 A 區）
HAN_RE = re.compile(r"[㐀-䶿一-鿿]+")
ABS_PATH_RE = re.compile(r"[A-Za-z]:[\\/][^\s\"'()]+|/(?:Users|home|root|mnt|tmp|var)/[^\s\"'()]+")


def send_msg(payload: dict) -> None:
    line = json.dumps(payload, ensure_ascii=True)
    with PROTO_LOCK:
        PROTO_OUT.write(line + "\n")
        PROTO_OUT.flush()


def sanitize(message: str) -> str:
    """遮蔽訊息中的本機絕對路徑。"""
    return ABS_PATH_RE.sub("<path>", " ".join(str(message).split()))[:300]


def log(message: str) -> None:
    print(f"[gpt-sovits] {message}", file=sys.stderr, flush=True)


def fail(message: str) -> "None":
    """啟動失敗：把原因寫到 stderr 最後一行（Node 端會帶進錯誤訊息）後結束。"""
    log(f"啟動失敗：{sanitize(message)}")
    raise SystemExit(1)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Persistent GPT-SoVITS TTS Worker")
    parser.add_argument("--repo", required=True, help="GPT-SoVITS repo directory")
    parser.add_argument("--version", default="v2ProPlus", help="模型版本（預設 v2ProPlus）")
    parser.add_argument("--ref-audio", help="參考音訊（3～10 秒）")
    parser.add_argument("--ref-text-file", help="參考音訊的 UTF-8 逐字稿檔")
    parser.add_argument("--ref-lang", default="zh", help="參考逐字稿語言：zh / ja / en")
    parser.add_argument("--readings", help="讀音表 JSON（只在行程記憶體內套用）")
    parser.add_argument("--work-dir", help="暫存目錄（存放官方程式會改寫的設定檔副本）")
    parser.add_argument("--device", default="cuda", help="cuda or cpu")
    parser.add_argument("--seed", type=int, default=42, help="Random seed")
    parser.add_argument("--speed", type=float, default=1.0, help="語速倍率")
    parser.add_argument("--target-rms", type=float, default=0.1, help="輸出音量目標（有聲音框 RMS；0 表示不調整）")
    parser.add_argument("--no-warmup", action="store_true", help="略過 ready 前的預熱推論")
    parser.add_argument(
        "--probe",
        action="append",
        default=[],
        metavar="TEXT",
        help="音素探測模式（可重複）：只載入文字前端，印出 TEXT 經讀音表後的音素，不載入語音模型",
    )
    parser.add_argument("--probe-lang", default="zh", help="音素探測的語言：zh / ja / en")
    return parser.parse_args()


def _parse_syllables(raw, label: str, expect: int) -> list[str]:
    if type(raw) is not str or not raw.strip():
        raise ValueError(f"{label} 的讀音必須是以空白分隔的拼音字串（例如 \"le4 se4\"）")
    syllables = raw.split()
    for syl in syllables:
        if not SYLLABLE_RE.fullmatch(syl):
            raise ValueError(f"{label} 的拼音「{syl}」格式錯誤：須為小寫拼音加聲調數字 1～5（輕聲寫 5，ü 寫 v）")
    if len(syllables) != expect:
        raise ValueError(f"{label} 有 {expect} 個字，卻給了 {len(syllables)} 個拼音")
    return syllables


def _is_han(text, min_len: int = 1) -> bool:
    return type(text) is str and len(text) >= min_len and HAN_RE.fullmatch(text) is not None


def parse_readings(data) -> dict:
    """驗證讀音表結構；格式錯誤時拋出 ValueError（訊息不含路徑）。規則須與 Node 端 parseGsvReadings 一致。"""
    if type(data) is not dict:
        raise ValueError("最外層必須是 JSON 物件")
    unknown = sorted(set(data.keys()) - READINGS_KEYS)
    if unknown:
        raise ValueError(f"不認得的欄位：{'、'.join(unknown)}")
    if "format" in data and data["format"] != READINGS_FORMAT:
        raise ValueError(f"format 必須是 {READINGS_FORMAT}")
    version = data.get("version")
    # 不接受 true、1.0 這類「相等但型別不對」的值
    if type(version) is not int or version != 1:
        raise ValueError("version 必須是 1")

    def section(name: str) -> dict:
        value = data.get(name, {})
        if type(value) is not dict:
            raise ValueError(f"{name} 必須是物件")
        return value

    words: dict[str, list[str]] = {}
    for key, raw in section("words").items():
        if not _is_han(key, 2):
            raise ValueError(f"words 的鍵「{key}」必須是兩個字以上的中文詞")
        words[key] = _parse_syllables(raw, f"words「{key}」", len(key))
    chars: dict[str, str] = {}
    for key, raw in section("chars").items():
        if not _is_han(key) or len(key) != 1:
            raise ValueError(f"chars 的鍵「{key}」必須是單一個中文字")
        chars[key] = _parse_syllables(raw, f"chars「{key}」", 1)[0]
    # standalone 的值可以是拼音字串（一律改），或 {"reading": 拼音, "onlyIf": 原讀音}（原本的讀音是 onlyIf 時才改）。
    standalone: dict[str, dict] = {}
    for key, raw in section("standalone").items():
        if not _is_han(key):
            raise ValueError(f"standalone 的鍵「{key}」必須是中文字詞")
        label = f"standalone「{key}」"
        if type(raw) is dict:
            unknown_fields = sorted(set(raw.keys()) - STANDALONE_KEYS)
            if unknown_fields:
                raise ValueError(f"{label} 有不認得的欄位：{'、'.join(unknown_fields)}")
            entry = {"reading": _parse_syllables(raw.get("reading"), label, len(key)), "onlyIf": None}
            if "onlyIf" in raw:
                entry["onlyIf"] = _parse_syllables(raw["onlyIf"], f"{label} 的 onlyIf", len(key))
        else:
            entry = {"reading": _parse_syllables(raw, label, len(key)), "onlyIf": None}
        standalone[key] = entry
    no_neutral_raw = data.get("noNeutralTone", [])
    if type(no_neutral_raw) is not list:
        raise ValueError("noNeutralTone 必須是陣列")
    no_neutral: list[str] = []
    for item in no_neutral_raw:
        if not _is_han(item, 2):
            raise ValueError(f"noNeutralTone 的項目「{item}」必須是兩個字以上的中文詞")
        no_neutral.append(item)
    rewrite_compounds = data.get("rewriteCompounds", True)
    if type(rewrite_compounds) is not bool:
        raise ValueError("rewriteCompounds 必須是 true 或 false")
    return {
        "words": words,
        "chars": chars,
        "standalone": standalone,
        "noNeutralTone": no_neutral,
        "rewriteCompounds": rewrite_compounds,
    }


def load_readings(path: Path | None) -> dict | None:
    if path is None:
        return None
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        fail(f"讀音表 {path.name} 無法讀取：{exc.strerror or exc}")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        fail(f"讀音表 {path.name} 不是有效的 JSON（第 {exc.lineno} 行第 {exc.colno} 欄：{exc.msg}）")
    try:
        return parse_readings(data)
    except ValueError as exc:
        fail(f"讀音表 {path.name} 格式錯誤：{exc}")
    return None


def _normalize_syllable(value) -> str:
    text = str(value).strip().lower()
    return text if text[-1:].isdigit() else f"{text}5"


def apply_readings(readings: dict) -> dict:
    """把讀音表套進官方文字前端（僅本行程記憶體）。須在 chdir 到 repo 並設定 sys.path 之後呼叫。"""
    import jieba_fast
    from text import chinese2
    from text.g2pw import g2pw as g2pw_mod
    from text.zh_normalization.char_convert import tranditional_to_simplified as t2s

    # 官方前端會先把輸入轉成簡體再斷詞，所以鍵一律用同一個函式轉成簡體後再比對。
    pp = g2pw_mod.pp_dict
    words = {t2s(k): list(v) for k, v in readings["words"].items()}
    chars = {t2s(k): v for k, v in readings["chars"].items()}
    standalone = {t2s(k): v for k, v in readings["standalone"].items()}
    drop_neutral = {t2s(w) for w in readings["noNeutralTone"]}

    # 整詞覆寫要生效，斷詞結果必須把它切成一個詞：在記憶體內的斷詞詞庫登記這個詞並調高詞頻
    # （不寫回任何檔案）。斷詞器原本不認得的詞以名詞登記。
    jieba_fast.initialize()
    for word in words:
        known = bool(jieba_fast.dt.FREQ.get(word))
        jieba_fast.add_word(word, tag=None if known else "n")

    # 官方詞典裡「含有該詞的複合詞」（例如 倒垃圾、太空垃圾）是整詞查表，不會再看單字，
    # 所以預設把這些既有條目中對應位置的讀音一併改掉；讀音表可用 rewriteCompounds=false 關閉。
    compounds: list[str] = []
    if readings.get("rewriteCompounds", True):
        for key in list(pp.keys()):
            value = pp[key]
            if not isinstance(value, list) or len(value) != len(key) or key in words:
                continue
            patched = None
            for word, syllables in words.items():
                if len(key) <= len(word):
                    continue
                start = key.find(word)
                while start >= 0:
                    if patched is None:
                        patched = list(value)
                    patched[start : start + len(word)] = syllables
                    start = key.find(word, start + len(word))
            if patched is not None and patched != value:
                pp[key] = patched
                compounds.append(key)
    pp.update(words)
    # 單字覆寫：凡是不在官方詞典裡、又含有該字的詞，該字都會改用這個讀音。
    for ch, syllable in chars.items():
        pp[ch] = [syllable]

    # 「僅在單獨成詞時」的覆寫：只有斷詞結果的整個詞剛好等於鍵時才套用，避免單字鍵外溢到其他詞。
    # 條目帶 onlyIf 時，還要原本會得到的讀音等於 onlyIf 才改（保留模型已判對的其他破音，例如 和麵 huo2、和了 hu2）。
    if standalone:
        original = chinese2.correct_pronunciation

        def correct_pronunciation(word, word_pinyins, _standalone=standalone, _original=original):
            current = _original(word, word_pinyins)
            hit = _standalone.get(word)
            if hit is None:
                return current
            only_if = hit["onlyIf"]
            if only_if is not None and [_normalize_syllable(p) for p in current] != only_if:
                return current
            return list(hit["reading"])

        chinese2.correct_pronunciation = correct_pronunciation

    # 從「必讀輕聲」詞表移除指定的詞（官方詞典在變調之前套用，改不了輕聲）。
    removed = 0
    if drop_neutral:
        modifier = chinese2.tone_modifier
        before = modifier.must_neural_tone_words
        after = type(before)(w for w in before if w not in drop_neutral)
        removed = len(before) - len(after)
        modifier.must_neural_tone_words = after

    # 逐條試轉音素：拼音寫錯（官方音節表沒有的拼音）會在這裡就失敗，不會等到合成時才出錯。
    from text.cleaner import clean_text

    for key in [*words.keys(), *chars.keys(), *standalone.keys()]:
        try:
            clean_text(key, "zh", "v2")
        except Exception as exc:
            raise ValueError(f"條目「{key}」的拼音無法轉成音素（{type(exc).__name__}）") from exc

    return {
        "words": len(words),
        "chars": len(chars),
        "standalone": len(standalone),
        "noNeutralTone": removed,
        "compounds": compounds,
    }


def describe_readings(stats: dict) -> str:
    """啟動日誌用的讀音表摘要：列出被自動改寫的複合詞（太多時截斷並標總數）。"""
    compounds = stats["compounds"]
    summary = (
        f"已套用讀音表：整詞 {stats['words']}、單字 {stats['chars']}、"
        f"單獨成詞 {stats['standalone']}、移出必讀輕聲 {stats['noNeutralTone']}"
    )
    if not compounds:
        return f"{summary}；沒有改寫官方詞典的複合詞"
    shown = "、".join(compounds[:COMPOUND_LOG_LIMIT])
    more = f"…等共 {len(compounds)} 個" if len(compounds) > COMPOUND_LOG_LIMIT else f"（共 {len(compounds)} 個）"
    return f"{summary}；一併改寫官方詞典的複合詞：{shown}{more}"


def setup_repo(repo: Path) -> None:
    if not (repo / "GPT_SoVITS").is_dir():
        fail("TTS_GSV_REPO 指向的目錄裡沒有 GPT_SoVITS 資料夾")
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["TQDM_DISABLE"] = "1"
    os.chdir(repo)
    sys.path.insert(0, str(repo))
    sys.path.insert(0, str(repo / "GPT_SoVITS"))


def run_probe(args: argparse.Namespace, readings: dict | None) -> int:
    from text.cleaner import clean_text

    if readings is not None:
        try:
            stats = apply_readings(readings)
        except ValueError as exc:
            fail(f"讀音表套用失敗：{exc}")
        log(describe_readings(stats))
    lang = args.probe_lang.strip().lower()
    if lang not in LANG_TO_GSV:
        fail("--probe-lang 只支援 zh、ja 或 en")
    for text in args.probe:
        phones, _word2ph, norm_text = clean_text(text, lang, "v2")
        with PROTO_LOCK:
            PROTO_OUT.write(f"{text} => [{lang}] {norm_text} => {' '.join(phones)}\n")
            PROTO_OUT.flush()
    return 0


def main() -> int:
    args = parse_args()
    repo = Path(args.repo).resolve()
    readings_path = Path(args.readings).resolve() if args.readings else None
    # 讀音表先驗證格式（不需載入任何模型，格式錯誤可立即回報）。
    readings = load_readings(readings_path)

    if args.probe:
        setup_repo(repo)
        return run_probe(args, readings)

    if args.version not in SUPPORTED_VERSIONS:
        fail(f"不支援的模型版本：{args.version}")
    if not args.ref_audio or not args.ref_text_file or not args.work_dir:
        fail("缺少 --ref-audio、--ref-text-file 或 --work-dir")
    ref_lang = str(args.ref_lang).strip().lower()
    if ref_lang not in LANG_TO_GSV:
        fail("參考逐字稿語言只支援 zh、ja 或 en")
    # 以下路徑須在 chdir 之前解析。
    ref_audio = Path(args.ref_audio).resolve()
    ref_text_file = Path(args.ref_text_file).resolve()
    work_dir = Path(args.work_dir).resolve()
    if not ref_audio.is_file():
        fail(f"找不到參考音訊 {ref_audio.name}")
    try:
        ref_text = ref_text_file.read_text(encoding="utf-8-sig").strip()
    except OSError as exc:
        fail(f"參考逐字稿 {ref_text_file.name} 無法讀取：{exc.strerror or exc}")
    if not ref_text:
        fail("參考逐字稿檔案為空")
    work_dir.mkdir(parents=True, exist_ok=True)

    load_start = time.perf_counter()
    import numpy as np
    import soundfile as sf

    # 官方限制參考音訊 3～10 秒；在載入模型前先檢查，超出範圍直接啟動失敗。
    try:
        ref_info = sf.info(str(ref_audio))
        ref_seconds = ref_info.frames / float(ref_info.samplerate)
    except Exception as exc:
        fail(f"參考音訊 {ref_audio.name} 無法讀取：{exc}")
    if not (REF_MIN_SECONDS <= ref_seconds <= REF_MAX_SECONDS):
        fail(
            f"參考音訊長度 {ref_seconds:.2f} 秒不在 GPT-SoVITS 要求的 3～10 秒範圍內，請更換或裁剪參考音訊"
        )

    setup_repo(repo)

    import torch
    import torchaudio
    from TTS_infer_pack.TTS import TTS, TTS_Config

    device = args.device
    if device == "cuda" and not torch.cuda.is_available():
        log("CUDA 無法使用，改用 CPU")
        device = "cpu"
    on_cuda = device == "cuda"

    def pin_cudnn() -> None:
        # 官方加速模組在匯入時會設 cudnn.benchmark=True：聲碼器的卷積每遇到新的輸入長度就試算各種演算法，
        # 試算當下會暫時配置數 GB 顯存（實測單段尖峰約 6.4 GB）。這裡固定關閉。
        torch.backends.cudnn.benchmark = False

    pin_cudnn()

    if args.version not in TTS_Config.default_configs:
        fail(f"這份 GPT-SoVITS 沒有 {args.version} 的預設設定")
    custom = dict(TTS_Config.default_configs[args.version])
    custom.update({"device": device, "is_half": on_cuda, "version": args.version})
    for key in ("t2s_weights_path", "vits_weights_path", "bert_base_path", "cnhuhbert_base_path"):
        if not os.path.exists(str(custom.get(key, ""))):
            fail(f"找不到 {args.version} 所需的模型檔（{key}），請先依官方說明放好預訓練模型")
    tts_config = TTS_Config({"custom": custom})
    # 官方程式在載入權重時會把目前設定寫回 configs_path；改指到暫存目錄，repo 內的 tts_infer.yaml 不會被動到。
    tts_config.configs_path = str(work_dir / "tts_infer.yaml")
    tts = TTS(tts_config)
    pin_cudnn()

    if readings is not None:
        try:
            readings_stats = apply_readings(readings)
        except ValueError as exc:
            fail(f"讀音表 {readings_path.name if readings_path else ''} 套用失敗：{exc}")
        log(describe_readings(readings_stats))

    gsv_ref_lang = LANG_TO_GSV[ref_lang]
    ref_audio_str = str(ref_audio)

    def mb(value: int) -> float:
        return round(value / (1024 * 1024), 1)

    def vram_now() -> float:
        return mb(torch.cuda.memory_allocated()) if on_cuda else 0.0

    def reset_peak() -> None:
        if on_cuda:
            torch.cuda.reset_peak_memory_stats()

    def read_peak() -> tuple[float, float]:
        if not on_cuda:
            return 0.0, 0.0
        return mb(torch.cuda.max_memory_allocated()), mb(torch.cuda.max_memory_reserved())

    def run_inference(text: str, lang: str, seed: int, speed: float):
        """回傳（取樣率, float32 單聲道波形）。"""
        pin_cudnn()
        inputs = {
            "text": text,
            "text_lang": LANG_TO_GSV[lang],
            "ref_audio_path": ref_audio_str,
            "prompt_text": ref_text,
            "prompt_lang": gsv_ref_lang,
            "top_k": 15,
            "top_p": 1,
            "temperature": 1,
            "text_split_method": "cut1",
            "batch_size": 1,
            "speed_factor": float(speed),
            "seed": int(seed),
            "parallel_infer": True,
            "repetition_penalty": 1.35,
        }
        chunks = []
        sample_rate = None
        for sample_rate, audio in tts.run(inputs):
            chunks.append(np.asarray(audio))
        if on_cuda:
            torch.cuda.synchronize()
        if not chunks or sample_rate is None:
            raise RuntimeError("GPT-SoVITS 未產生任何音訊")
        audio = np.concatenate(chunks) if len(chunks) > 1 else chunks[0]
        if audio.dtype == np.int16:
            wav = audio.astype(np.float32) / 32768.0
        else:
            wav = audio.astype(np.float32)
        return int(sample_rate), wav

    def normalize_volume(wav, sample_rate: int, target_rms: float):
        """把「有聲音框」的 RMS 調到目標值；增益上限 4 倍，且峰值不超過 0.98（等比例縮小，不做硬削波）。"""
        hop = max(1, int(sample_rate * 0.02))
        count = len(wav) // hop
        rms_active = 0.0
        if count > 0:
            frames = wav[: count * hop].reshape(count, hop)
            frame_rms = np.sqrt(np.mean(frames * frames, axis=1))
            active = frame_rms > 0.01
            if bool(active.any()):
                rms_active = float(np.sqrt(np.mean(frames[active] ** 2)))
        if rms_active <= 0.0:
            rms_active = float(np.sqrt(np.mean(wav * wav))) if len(wav) else 0.0
        peak = float(np.max(np.abs(wav))) if len(wav) else 0.0
        gain = 1.0
        if target_rms > 0 and rms_active > 1e-5:
            gain = min(target_rms / rms_active, 4.0)
        if peak * gain > 0.98:
            gain = 0.98 / peak
        return wav * gain, gain

    # 啟動時就把參考音訊編碼好：參考音訊有問題（格式、長度）在這裡直接啟動失敗，不拖到第一次合成。
    model_peak_mb, _ = read_peak()
    reset_peak()
    try:
        tts.set_ref_audio(ref_audio_str)
    except Exception as exc:
        fail(f"參考音訊 {ref_audio.name} 無法使用：{exc}")
    ref_peak_mb, _ = read_peak()
    log(f"模型載入顯存尖峰 {model_peak_mb} MB｜參考音訊編碼顯存尖峰 {ref_peak_mb} MB")

    load_seconds = time.perf_counter() - load_start
    load_peak_mb = max(model_peak_mb, ref_peak_mb)

    # ready 前預熱：各語言各跑一次（僅 CUDA；CPU 時略過以免撞啟動逾時）。結果丟棄，失敗不阻斷 ready。
    warmup_seconds = 0.0
    warmup_peak_mb = 0.0
    warmup_reserved_peak_mb = 0.0
    if on_cuda and not args.no_warmup:
        reset_peak()
        warmup_start = time.perf_counter()
        for warm_lang, warm_text in WARMUP_ITEMS:
            try:
                t_item = time.perf_counter()
                reset_peak()
                run_inference(warm_text, warm_lang, args.seed, 1.0)
                item_peak_mb, item_reserved_mb = read_peak()
                warmup_peak_mb = max(warmup_peak_mb, item_peak_mb)
                warmup_reserved_peak_mb = max(warmup_reserved_peak_mb, item_reserved_mb)
                log(f"預熱[{warm_lang}] {time.perf_counter() - t_item:.2f}s｜顯存尖峰 {item_peak_mb} MB")
            except Exception as exc:
                log(f"預熱推論失敗（不影響就緒）：{sanitize(str(exc))}")
        warmup_seconds = time.perf_counter() - warmup_start
        torch.cuda.empty_cache()

    # ready 只帶 Node 端會讀的欄位；其餘量測值寫在上面的 stderr 日誌。
    send_msg(
        {
            "type": "ready",
            "worker": "gpt-sovits",
            "device": device,
            "sampleRate": int(tts.configs.sampling_rate),
            "loadSeconds": round(load_seconds + warmup_seconds, 3),
            "warmupSeconds": round(warmup_seconds, 3),
            "vramAllocatedMb": vram_now(),
            "vramPeakMb": max(load_peak_mb, warmup_peak_mb),
        }
    )

    task_queue: queue.Queue[dict | None] = queue.Queue()
    # 以下三個狀態一律在 state_lock 內讀寫：
    # pending_ids＝已收到、尚未結束的請求；cancelled_ids＝其中被要求取消的；active_id＝正在推論的那一個。
    state_lock = threading.Lock()
    pending_ids: set[str] = set()
    cancelled_ids: set[str] = set()
    active_id_box = {"id": ""}

    def mark_cancelled(req_id: str) -> None:
        with state_lock:
            # 不認得或已結束的請求：直接忽略，不留下紀錄
            if not req_id or req_id not in pending_ids:
                return
            cancelled_ids.add(req_id)
            # 「是否為進行中的請求」與「呼叫 stop」在同一把鎖內完成，主迴圈切換 active_id 也要拿這把鎖，
            # 所以 stop 不會落到下一個請求頭上。（推論不保證能中斷；結束後一律不寫出輸出。）
            if active_id_box["id"] == req_id:
                try:
                    tts.stop()
                except Exception:
                    pass

    def cancel_active() -> None:
        with state_lock:
            active = active_id_box["id"]
        mark_cancelled(active)

    def is_cancelled(req_id: str) -> bool:
        with state_lock:
            return req_id in cancelled_ids

    def begin_request(req_id: str) -> bool:
        """把請求標成進行中；若它在排隊時已被取消則回傳 False。"""
        with state_lock:
            if req_id in cancelled_ids:
                return False
            active_id_box["id"] = req_id
            return True

    def finish_request(req_id: str) -> None:
        with state_lock:
            if active_id_box["id"] == req_id:
                active_id_box["id"] = ""
            pending_ids.discard(req_id)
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
                # 合法 JSON 但不是物件（數字、陣列、字串…）：忽略這一行，不可讓讀取執行緒結束
                if type(msg) is not dict:
                    continue
                cmd = msg.get("cmd")
                if cmd == "shutdown":
                    cancel_active()
                    task_queue.put(None)
                    return
                if cmd == "cancel":
                    mark_cancelled(str(msg.get("id") or ""))
                    continue
                if cmd == "ping":
                    send_msg({"id": msg.get("id"), "ok": True, "pong": True})
                    continue
                req_id = str(msg.get("id") or "")
                if req_id:
                    with state_lock:
                        pending_ids.add(req_id)
                task_queue.put(msg)
        finally:
            task_queue.put(None)

    threading.Thread(target=reader_loop, daemon=True).start()

    def handle_request(req: dict, req_id: str) -> dict:
        """處理一個請求並回傳要送出的回應。"""
        cancelled_msg = {"id": req_id, "ok": False, "cancelled": True, "error": "cancelled"}
        if req.get("cmd") != "synthesize":
            return {"id": req_id, "ok": False, "error": f"unknown cmd: {req.get('cmd')}"}
        text = str(req.get("text") or "").strip()
        lang = str(req.get("lang") or "").strip().lower()
        output_pcm = str(req.get("outputPcm") or "").strip()
        if not text or not output_pcm:
            return {"id": req_id, "ok": False, "error": "missing text or output path"}
        if lang not in LANG_TO_GSV:
            return {"id": req_id, "ok": False, "error": f"unsupported lang: {lang or '(empty)'}"}
        if not begin_request(req_id):
            return cancelled_msg

        t0 = time.perf_counter()
        try:
            seed = int(req.get("seed", args.seed))
            speed = float(req.get("speed", args.speed))
            target_rms = float(req.get("targetRms", args.target_rms))
            reset_peak()
            sample_rate, wav = run_inference(text, lang, seed, speed)
            peak_mb, _reserved_peak_mb = read_peak()

            # 取消的請求不得寫出輸出（推論本身不一定能中途停下）。
            if is_cancelled(req_id):
                return cancelled_msg

            if not np.isfinite(wav).all() or float(np.max(np.abs(wav))) < 1e-4:
                raise RuntimeError("GPT-SoVITS 產出無效或靜音音訊")

            wav, gain = normalize_volume(wav, sample_rate, target_rms)
            mono = wav
            if sample_rate != 48000:
                tensor = torch.from_numpy(np.ascontiguousarray(wav)).unsqueeze(0)
                mono = torchaudio.functional.resample(tensor, sample_rate, 48000)[0].numpy()
                # 重取樣的濾波可能讓峰值略為超出，再保險一次（等比例縮小）。
                resampled_peak = float(np.max(np.abs(mono)))
                if resampled_peak > 0.99:
                    mono = mono * (0.98 / resampled_peak)
            mono_i16 = np.clip(np.round(mono * 32767.0), -32768, 32767).astype("<i2")
            stereo_i16 = np.repeat(mono_i16[:, None], 2, axis=1).reshape(-1)

            if is_cancelled(req_id):
                return cancelled_msg
            Path(output_pcm).write_bytes(stereo_i16.tobytes())

            elapsed = time.perf_counter() - t0
            log(f"完成[{lang}] {elapsed:.2f}s｜音量增益 ×{gain:.2f}｜顯存尖峰 {peak_mb} MB")
            return {
                "id": req_id,
                "ok": True,
                "sampleRate": sample_rate,
                "audioSeconds": round(len(wav) / sample_rate, 3),
                "elapsedSeconds": round(elapsed, 3),
                "vramAllocatedMb": vram_now(),
                "vramPeakMb": peak_mb,
            }
        except Exception as exc:
            if is_cancelled(req_id):
                return cancelled_msg
            return {"id": req_id, "ok": False, "error": sanitize(str(exc) or type(exc).__name__)}

    while True:
        req = task_queue.get()
        if req is None:
            break
        req_id = str(req.get("id") or "")
        try:
            response = handle_request(req, req_id)
        finally:
            finish_request(req_id)
        send_msg(response)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
