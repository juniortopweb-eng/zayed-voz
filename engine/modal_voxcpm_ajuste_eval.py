"""Ajuste fino do VoxCPM2 para fidelidade: tamanho do trecho, referência longa (todas as gravações), passos e cfg.
Uso: modal run modal_voxcpm_ajuste_eval.py --pasta <dir> --principal ibra-wpe-df.wav --extras kkk-wpe-df.wav,jose-wpe-df.wav,ibrahim-wpe-df.wav"""
import modal

app = modal.App("zayed-voz-voxcpm-ajuste")
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("voxcpm", "soundfile", "librosa", "transformers", "accelerate")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "PYTHONUTF8": "1"})
)

TEXTO = ("Oi, tudo bem? Hoje eu quero te mostrar uma novidade que vai mudar a forma como você trabalha. "
         "É simples, rápido e funciona de verdade. Fica comigo até o final.")


def _corta(y, sr, alvo, maxs):
    import librosa
    if len(y) <= maxs * sr:
        return y
    iv = librosa.effects.split(y, top_db=35)
    fins = [e for _, e in iv if alvo * sr * 0.6 <= e <= maxs * sr]
    return y[: (min(fins, key=lambda e: abs(e - alvo * sr)) if fins else int(alvo * sr))]


@app.function(gpu="L4", volumes={"/cache": cache}, timeout=3600, image=image)
def varrer(principal: bytes, extras: list, seeds: int = 2) -> dict:
    import io, numpy as np, soundfile as sf, librosa, torch
    from transformers import pipeline
    from voxcpm import VoxCPM
    asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")
    model = VoxCPM.from_pretrained("openbmb/VoxCPM2", load_denoiser=False)
    SR = 16000
    y, _ = librosa.load(io.BytesIO(principal), sr=SR, mono=True)
    def prompt(seg):
        t = _corta(y, SR, seg, seg + 6); p = f"/tmp/p{seg}.wav"; sf.write(p, t, SR)
        return p, asr(t.copy(), generate_kwargs={"language": "portuguese", "task": "transcribe"})["text"].strip()
    p12, t12 = prompt(12); p25, t25 = prompt(24)
    # referência longa: todas as gravações juntas (com 0,3 s de silêncio entre elas)
    partes = [y] + [librosa.load(io.BytesIO(b), sr=SR, mono=True)[0] for b in extras]
    gap = np.zeros(int(0.3 * SR), dtype=np.float32)
    longa = np.concatenate([np.concatenate([p, gap]) for p in partes]); sf.write("/tmp/longa.wav", longa, SR)
    sf.write("/tmp/ref-principal.wav", y, SR)
    cfgs = {
        "base":        dict(prompt_wav_path=p12, prompt_text=t12, reference_wav_path=p12, cfg_value=2.0, inference_timesteps=10),
        "passos25":    dict(prompt_wav_path=p12, prompt_text=t12, reference_wav_path=p12, cfg_value=2.0, inference_timesteps=25),
        "trecho24":    dict(prompt_wav_path=p25, prompt_text=t25, reference_wav_path=p25, cfg_value=2.0, inference_timesteps=10),
        "ref30":       dict(prompt_wav_path=p12, prompt_text=t12, reference_wav_path="/tmp/ref-principal.wav", cfg_value=2.0, inference_timesteps=10),
        "reflonga":    dict(prompt_wav_path=p12, prompt_text=t12, reference_wav_path="/tmp/longa.wav", cfg_value=2.0, inference_timesteps=10),
        "cfg1.5":      dict(prompt_wav_path=p12, prompt_text=t12, reference_wav_path=p12, cfg_value=1.5, inference_timesteps=10),
        "cfg3":        dict(prompt_wav_path=p12, prompt_text=t12, reference_wav_path=p12, cfg_value=3.0, inference_timesteps=10),
        "combo":       dict(prompt_wav_path=p25, prompt_text=t25, reference_wav_path="/tmp/longa.wav", cfg_value=2.0, inference_timesteps=25),
    }
    out = {}
    for nome, kw in cfgs.items():
        for s in range(seeds):
            torch.manual_seed(s)
            try:
                wav = model.generate(text=TEXTO, retry_badcase=True, **kw)
            except Exception as e:
                print("falhou", nome, e); continue
            bio = io.BytesIO(); sf.write(bio, np.asarray(wav, dtype=np.float32), model.tts_model.sample_rate, format="WAV")
            out[f"vox-{nome}-s{s}"] = bio.getvalue()
    bio = io.BytesIO(); sf.write(bio, longa, SR, format="WAV"); out["_todas"] = bio.getvalue()
    return out


@app.local_entrypoint()
def main(pasta: str, principal: str, extras: str = ""):
    import pathlib
    p = pathlib.Path(pasta)
    r = varrer.remote((p / principal).read_bytes(), [(p / n).read_bytes() for n in extras.split(",") if n])
    for k, v in r.items():
        (p / f"{k}.wav").write_bytes(v); print("salvo", k)
