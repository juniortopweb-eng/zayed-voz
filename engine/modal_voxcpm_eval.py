"""Teste do VoxCPM2 (OpenBMB, Apache 2.0) clonando uma voz, para comparar com o motor atual.
Uso: modal run modal_voxcpm_eval.py --pasta <dir> --refs ibra.wav,ibra-wpe-df.wav"""
import modal

app = modal.App("zayed-voz-voxcpm-eval")
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("voxcpm", "soundfile", "librosa", "transformers", "accelerate")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "PYTHONUTF8": "1"})
)

TEXTO = ("Oi, tudo bem? Hoje eu quero te mostrar uma novidade que vai mudar a forma como você trabalha. "
         "É simples, rápido e funciona de verdade. Fica comigo até o final.")


def _trecho(y, sr, alvo=12.0, maxs=18.0):
    """Corta a referência num fim de pausa perto de `alvo` segundos (o VoxCPM continua a partir dela)."""
    import librosa, numpy as np
    if len(y) <= maxs * sr:
        return y
    iv = librosa.effects.split(y, top_db=35)
    fins = [e for _, e in iv if alvo * sr * 0.6 <= e <= maxs * sr]
    fim = min(fins, key=lambda e: abs(e - alvo * sr)) if fins else int(alvo * sr)
    return y[:fim]


@app.function(gpu="L4", volumes={"/cache": cache}, timeout=1800, image=image)
def clonar(refs: dict, texto: str = TEXTO) -> dict:
    import io, numpy as np, soundfile as sf, librosa, torch
    from transformers import pipeline
    from voxcpm import VoxCPM
    asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")
    model = VoxCPM.from_pretrained("openbmb/VoxCPM2", load_denoiser=False)
    sr_out = model.tts_model.sample_rate
    out, info = {}, {}
    torch.manual_seed(42)
    for nome, b in refs.items():
        y, _ = librosa.load(io.BytesIO(b), sr=16000, mono=True)
        y = _trecho(y, 16000)
        p = f"/tmp/{nome}.wav"; sf.write(p, y, 16000)
        txt = asr(y.copy(), generate_kwargs={"language": "portuguese", "task": "transcribe"})["text"].strip()
        info[nome] = {"seg": round(len(y) / 16000, 1), "texto": txt}
        modos = {
            "so-ref": dict(reference_wav_path=p),
            "completa": dict(prompt_wav_path=p, prompt_text=txt, reference_wav_path=p),
        }
        for modo, kw in modos.items():
            wav = model.generate(text=texto, cfg_value=2.0, inference_timesteps=10, retry_badcase=True, **kw)
            bio = io.BytesIO(); sf.write(bio, np.asarray(wav, dtype=np.float32), sr_out, format="WAV")
            out[f"clone-vox-{modo}-{nome}"] = bio.getvalue()
    return {"audios": out, "info": info}


@app.local_entrypoint()
def main(pasta: str, refs: str):
    import pathlib, json
    p = pathlib.Path(pasta)
    r = clonar.remote({pathlib.Path(n).stem: (p / n).read_bytes() for n in refs.split(",")})
    print(json.dumps(r["info"], ensure_ascii=False, indent=1))
    for k, v in r["audios"].items():
        (p / f"{k}.wav").write_bytes(v); print("salvo", k)
