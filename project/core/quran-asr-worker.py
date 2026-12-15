import base64
import json
import os
import shutil
import sys
import time
import warnings

warnings.filterwarnings("ignore")

try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

MODEL_ID = "tarteel-ai/whisper-base-ar-quran"
_DLL_HANDLES = []


def register_cuda_dll_dirs():
    if os.name != "nt":
        return
    try:
        import site
        import sysconfig

        roots = []
        purelib = sysconfig.get_paths().get("purelib")
        if purelib:
            roots.append(purelib)
        try:
            roots.extend(site.getsitepackages())
        except Exception:
            pass
        try:
            user_site = site.getusersitepackages()
            if user_site:
                roots.append(user_site)
        except Exception:
            pass

        rel_candidates = [
            os.path.join("torch", "lib"),
            os.path.join("nvidia", "cublas", "bin"),
            os.path.join("nvidia", "cudnn", "bin"),
            os.path.join("nvidia", "cuda_runtime", "bin"),
        ]
        seen = set()
        for root in roots:
            for rel in rel_candidates:
                d = os.path.join(root, rel)
                if d not in seen and os.path.isdir(d):
                    seen.add(d)
                    try:
                        _DLL_HANDLES.append(os.add_dll_directory(d))
                    except Exception:
                        pass
                    os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")
    except Exception:
        pass


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def get_ct2_dir():
    override = os.getenv("QAC_DATA_DIR")
    if override:
        return os.path.join(override, "ct2-quran-base")
    if os.name == "nt":
        base = os.getenv("APPDATA") or os.path.expanduser("~")
        return os.path.join(base, "quran-audio-corrector", "ct2-quran-base")
    if sys.platform == "darwin":
        return os.path.join(
            os.path.expanduser("~/Library/Application Support"),
            "quran-audio-corrector",
            "ct2-quran-base",
        )
    return os.path.join(os.path.expanduser("~/.quran-audio-corrector"), "ct2-quran-base")


def ct2_ready(ct2_dir):
    return os.path.isfile(os.path.join(ct2_dir, "model.bin")) and os.path.isfile(
        os.path.join(ct2_dir, "tokenizer.json")
    )


def ensure_ct2_model(model_id, ct2_dir, device):
    if ct2_ready(ct2_dir):
        return ct2_dir

    from ctranslate2.converters import TransformersConverter
    from huggingface_hub import snapshot_download
    from transformers import AutoProcessor, AutoTokenizer

    try:
        src_dir = snapshot_download(model_id, local_files_only=True)
    except Exception:
        emit({"type": "status", "state": "downloading", "device": device})
        src_dir = snapshot_download(model_id)

    tmp_dir = ct2_dir + ".tmp"
    if os.path.isdir(tmp_dir):
        shutil.rmtree(tmp_dir, ignore_errors=True)
    os.makedirs(os.path.dirname(ct2_dir), exist_ok=True)

    quant = "float16" if device == "cuda" else "int8"
    TransformersConverter(src_dir).convert(tmp_dir, quantization=quant, force=True)
    AutoProcessor.from_pretrained(src_dir).save_pretrained(tmp_dir)
    AutoTokenizer.from_pretrained(src_dir, use_fast=True).save_pretrained(tmp_dir)

    if os.path.isdir(ct2_dir):
        shutil.rmtree(ct2_dir, ignore_errors=True)
    os.replace(tmp_dir, ct2_dir)
    return ct2_dir


def resample_24k_to_16k(samples_f32, np):
    if samples_f32.size == 0:
        return samples_f32
    src_len = samples_f32.size
    dst_len = max(1, int(round(src_len * (16000.0 / 24000.0))))
    src_idx = np.linspace(0.0, float(src_len - 1), dst_len, dtype=np.float32)
    return np.interp(src_idx, np.arange(src_len, dtype=np.float32), samples_f32).astype(np.float32)


def main():
    try:
        import numpy as np
    except Exception as exc:
        emit({"type": "error", "fatal": True, "message": f"Missing numpy: {exc}"})
        return 1

    t0 = time.time()
    backend = None
    device = "cpu"
    fw_model = None
    tf_torch = None
    tf_processor = None
    tf_model = None
    tf_dtype = None

    # Primary fast path: CTranslate2 / faster-whisper (~7x faster than transformers)
    try:
        register_cuda_dll_dirs()
        import ctranslate2
        from faster_whisper import WhisperModel

        has_cuda = False
        try:
            has_cuda = ctranslate2.get_cuda_device_count() > 0
        except Exception:
            has_cuda = False

        # On macOS without CUDA, prefer MPS via transformers if faster-whisper isn't forced,
        # otherwise use faster-whisper CUDA float16 / CPU int8.
        device = "cuda" if has_cuda else "cpu"
        compute_type = "float16" if has_cuda else "int8"
        emit({"type": "status", "state": "loading", "device": device, "engine": "faster-whisper"})

        ct2_dir = ensure_ct2_model(MODEL_ID, get_ct2_dir(), device)
        try:
            fw_model = WhisperModel(
                ct2_dir, device=device, compute_type=compute_type, local_files_only=True
            )
        except Exception:
            device = "cpu"
            compute_type = "int8"
            fw_model = WhisperModel(
                ct2_dir, device="cpu", compute_type="int8", local_files_only=True
            )

        # Warm-up pass so CUDA kernels are initialized before first real audio window
        warm_audio = np.zeros(16000, dtype=np.float32)
        warm_segs, _ = fw_model.transcribe(
            warm_audio,
            language="ar",
            task="transcribe",
            beam_size=1,
            best_of=1,
            temperature=0.0,
            without_timestamps=True,
            condition_on_previous_text=False,
            vad_filter=False,
            max_new_tokens=4,
        )
        list(warm_segs)
        backend = "faster-whisper"
    except Exception:
        fw_model = None

    # Fallback path: HuggingFace transformers (e.g. macOS MPS or environments without faster-whisper)
    if backend is None:
        try:
            import torch
            from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor
        except Exception as exc:
            emit({"type": "error", "fatal": True, "message": f"Missing Python dependencies: {exc}"})
            return 1

        tf_torch = torch
        if torch.cuda.is_available():
            device = "cuda"
            tf_dtype = torch.float16
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            device = "mps"
            tf_dtype = torch.float16
        else:
            device = "cpu"
            tf_dtype = torch.float32

        emit({"type": "status", "state": "loading", "device": device, "engine": "transformers"})
        try:
            try:
                tf_processor = AutoProcessor.from_pretrained(MODEL_ID, local_files_only=True)
                tf_model = AutoModelForSpeechSeq2Seq.from_pretrained(
                    MODEL_ID, dtype=tf_dtype, local_files_only=True
                )
            except Exception:
                emit({"type": "status", "state": "downloading", "device": device})
                tf_processor = AutoProcessor.from_pretrained(MODEL_ID)
                tf_model = AutoModelForSpeechSeq2Seq.from_pretrained(MODEL_ID, dtype=tf_dtype)

            try:
                tf_model = tf_model.to(device).eval()
            except Exception:
                device = "cpu"
                tf_dtype = torch.float32
                tf_model = tf_model.to(device=device, dtype=tf_dtype).eval()

            warm_audio = np.zeros(16000, dtype=np.float32)
            warm_inputs = tf_processor(
                warm_audio, sampling_rate=16000, return_tensors="pt", return_attention_mask=True
            )
            warm_feats = warm_inputs.input_features.to(device=device, dtype=tf_dtype)
            with torch.inference_mode():
                _ = tf_model.generate(warm_feats, max_new_tokens=4, do_sample=False, num_beams=1)
            backend = "transformers"
        except Exception as exc:
            emit({"type": "error", "fatal": True, "message": f"Model init failed: {exc}"})
            return 1

    emit({
        "type": "status",
        "state": "ready",
        "device": device,
        "engine": backend,
        "loadMs": int(round((time.time() - t0) * 1000)),
    })

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue

        cmd = msg.get("cmd")
        if cmd == "quit":
            break
        if cmd != "audio":
            continue

        seq = int(msg.get("seq") or 0)
        b64 = msg.get("pcm16_b64") or ""
        src_rate = int(msg.get("sampleRate") or 24000)

        try:
            raw_bytes = base64.b64decode(b64)
            if len(raw_bytes) < 320:
                emit({"type": "transcript", "seq": seq, "text": "", "rms": 0.0, "silent": True})
                continue

            pcm = np.frombuffer(raw_bytes, dtype="<i2").astype(np.float32) / 32768.0
            if src_rate != 16000:
                audio_16k = resample_24k_to_16k(pcm, np) if src_rate == 24000 else np.interp(
                    np.linspace(0.0, float(pcm.size - 1), max(1, int(round(pcm.size * (16000.0 / src_rate)))), dtype=np.float32),
                    np.arange(pcm.size, dtype=np.float32),
                    pcm,
                ).astype(np.float32)
            else:
                audio_16k = pcm

            rms = float(np.sqrt(np.mean(audio_16k * audio_16k)))
            peak = float(np.max(np.abs(audio_16k)))
            if rms < 0.0007 or peak < 0.004:
                emit({"type": "transcript", "seq": seq, "text": "", "rms": round(rms, 5), "silent": True})
                continue

            if peak < 0.35:
                gain = min(0.6 / max(peak, 1e-4), 14.0)
                audio_16k = np.clip(audio_16k * gain, -1.0, 1.0)

            t_inf = time.time()
            if backend == "faster-whisper":
                segments, _ = fw_model.transcribe(
                    audio_16k,
                    language="ar",
                    task="transcribe",
                    beam_size=2 if device == "cuda" else 1,
                    best_of=1,
                    no_repeat_ngram_size=3,
                    temperature=0.0,
                    without_timestamps=True,
                    condition_on_previous_text=False,
                    vad_filter=False,
                    no_speech_threshold=None,
                    max_new_tokens=96,
                )
                text = " ".join(s.text.strip() for s in segments if s.text).strip()
            else:
                feats = tf_processor(
                    audio_16k, sampling_rate=16000, return_tensors="pt", return_attention_mask=True
                )
                input_features = feats.input_features.to(device=device, dtype=tf_dtype)
                with tf_torch.inference_mode():
                    pred_ids = tf_model.generate(
                        input_features,
                        max_new_tokens=96,
                        do_sample=False,
                        num_beams=1,
                        no_repeat_ngram_size=3,
                    )
                decoded = tf_processor.batch_decode(pred_ids, skip_special_tokens=True)
                text = (decoded[0] if decoded else "").strip()

            emit({
                "type": "transcript",
                "seq": seq,
                "text": text,
                "rms": round(rms, 5),
                "silent": False,
                "inferMs": int(round((time.time() - t_inf) * 1000)),
            })
        except Exception as exc:
            emit({"type": "error", "seq": seq, "fatal": False, "message": str(exc)})

    return 0


if __name__ == "__main__":
    sys.exit(main())
