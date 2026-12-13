import base64
import json
import sys
import time
import warnings

warnings.filterwarnings("ignore")

try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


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
        import torch
        from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor
    except Exception as exc:
        emit({"type": "error", "fatal": True, "message": f"Missing Python dependencies: {exc}"})
        return 1

    model_id = "tarteel-ai/whisper-base-ar-quran"
    if torch.cuda.is_available():
        device = "cuda"
        dtype = torch.float16
    elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        device = "mps"
        dtype = torch.float16
    else:
        device = "cpu"
        dtype = torch.float32

    t0 = time.time()
    emit({"type": "status", "state": "loading", "device": device})

    try:
        try:
            processor = AutoProcessor.from_pretrained(model_id, local_files_only=True)
            model = AutoModelForSpeechSeq2Seq.from_pretrained(
                model_id, dtype=dtype, local_files_only=True
            )
        except Exception:
            emit({"type": "status", "state": "downloading", "device": device})
            processor = AutoProcessor.from_pretrained(model_id)
            model = AutoModelForSpeechSeq2Seq.from_pretrained(model_id, dtype=dtype)

        try:
            model = model.to(device).eval()
        except Exception:
            device = "cpu"
            dtype = torch.float32
            model = model.to(device=device, dtype=dtype).eval()

        forced_decoder_ids = None
        try:
            forced_decoder_ids = processor.get_decoder_prompt_ids(language="ar", task="transcribe")
        except Exception:
            forced_decoder_ids = None

        # Warm-up a tiny pass on GPU/MPS so first real inference is fast
        warm_audio = np.zeros(16000, dtype=np.float32)
        warm_inputs = processor(
            warm_audio, sampling_rate=16000, return_tensors="pt", return_attention_mask=True
        )
        warm_feats = warm_inputs.input_features.to(device=device, dtype=dtype)
        with torch.inference_mode():
            _ = model.generate(warm_feats, max_new_tokens=4, do_sample=False, num_beams=1)

        emit({
            "type": "status",
            "state": "ready",
            "device": device,
            "loadMs": int(round((time.time() - t0) * 1000)),
        })
    except Exception as exc:
        emit({"type": "error", "fatal": True, "message": f"Model init failed: {exc}"})
        return 1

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
        prompt_text = str(msg.get("prompt") or "").strip()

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
            if rms < 0.005 or peak < 0.015:
                emit({"type": "transcript", "seq": seq, "text": "", "rms": round(rms, 5), "silent": True})
                continue

            if peak < 0.35:
                gain = min(0.6 / max(peak, 1e-4), 8.0)
                audio_16k = np.clip(audio_16k * gain, -1.0, 1.0)

            t_inf = time.time()
            feats = processor(
                audio_16k, sampling_rate=16000, return_tensors="pt", return_attention_mask=True
            )
            input_features = feats.input_features.to(device=device, dtype=dtype)
            gen_kwargs = {
                "max_new_tokens": 96,
                "do_sample": False,
                "num_beams": 1,
                "no_repeat_ngram_size": 3,
            }
            if forced_decoder_ids is not None:
                gen_kwargs["forced_decoder_ids"] = forced_decoder_ids
            if prompt_text and hasattr(processor, "get_prompt_ids"):
                try:
                    p_ids = processor.get_prompt_ids(prompt_text, return_tensors="pt")
                    if p_ids is not None and p_ids.numel() > 0:
                        gen_kwargs["prompt_ids"] = p_ids.to(device=device)
                except Exception:
                    pass

            with torch.inference_mode():
                pred_ids = model.generate(input_features, **gen_kwargs)

            decoded = processor.batch_decode(pred_ids, skip_special_tokens=True)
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
