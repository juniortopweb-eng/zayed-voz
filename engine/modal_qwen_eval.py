"""Comparação Chatterbox x Qwen3-TTS (Apache 2.0) com a mesma referência. Uso: modal run modal_qwen_eval.py --pasta <dir>"""
import modal

app = modal.App("zayed-voz-qwen-eval")
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "sox")
    .pip_install("qwen-tts", "soundfile", "librosa", "speechbrain", "transformers")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf"})
)

TEXTOS = [
    "Oi, tudo bem? Hoje eu quero te contar uma novidade que vai mudar o jeito como você trabalha.",
    "A reunião foi ótima, mas a gente ainda precisa revisar os números antes de enviar a proposta para o cliente.",
]


@app.function(gpu="L4", volumes={"/cache": cache}, timeout=1800, image=image)
def avaliar(ref: bytes, outros: dict) -> dict:
    import io, time, torch, soundfile as sf, librosa, numpy as np
    from transformers import pipeline
    from qwen_tts import Qwen3TTSModel
    from speechbrain.inference.speaker import EncoderClassifier

    open("/tmp/ref.wav", "wb").write(ref)
    w16, _ = librosa.load("/tmp/ref.wav", sr=16000)
    asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")
    ref_text = asr({"raw": w16, "sampling_rate": 16000}, generate_kwargs={"language": "pt"})["text"].strip()
    del asr
    out, wavs = {"ref_text_len": len(ref_text)}, {}
    for size in ["1.7B", "0.6B"]:
        m = Qwen3TTSModel.from_pretrained(f"Qwen/Qwen3-TTS-12Hz-{size}-Base", device_map="cuda", dtype=torch.bfloat16)
        prompt = m.create_voice_clone_prompt(ref_audio="/tmp/ref.wav", ref_text=ref_text)
        for i, t in enumerate(TEXTOS, 1):
            t0 = time.time()
            ws, sr = m.generate_voice_clone(text=t, language="Portuguese", voice_clone_prompt=prompt)
            buf = io.BytesIO(); sf.write(buf, ws[0], sr, format="WAV")
            wavs[f"qwen{size}-{i}"] = buf.getvalue()
            out[f"qwen{size}-{i}-tempo"] = round(time.time() - t0, 1)
        del m; torch.cuda.empty_cache()
    wavs.update(outros)
    cache.commit()
    ecapa = EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir="/cache/ecapa", run_opts={"device": "cuda"})
    emb = lambda w: torch.nn.functional.normalize(ecapa.encode_batch(torch.tensor(w).unsqueeze(0)).squeeze(), dim=0)
    er = emb(w16)
    for k, b in wavs.items():
        w, sr = sf.read(io.BytesIO(b), dtype="float32")
        if w.ndim > 1: w = w.mean(1)
        w = librosa.resample(w, orig_sr=sr, target_sr=16000)
        iv = librosa.effects.split(w, top_db=35)
        fala = sum(b - a for a, b in iv) / 16000
        out[k] = {"sim": round(float(er @ emb(w)), 3), "dur": round(len(w) / 16000, 2), "pausa": round(len(w) / 16000 - fala, 2)}
    return {"metricas": out, "wavs": {k: v for k, v in wavs.items() if k.startswith("qwen")}}


@app.local_entrypoint()
def main(pasta: str):
    import json, pathlib
    p = pathlib.Path(pasta)
    outros = {f.stem: f.read_bytes() for f in p.glob("chatterbox-*.wav")}
    r = avaliar.remote((p / "ref.wav").read_bytes(), outros)
    for k, v in r["wavs"].items():
        (p / f"{k}.wav").write_bytes(v)
    print(json.dumps(r["metricas"], indent=1, ensure_ascii=False))
