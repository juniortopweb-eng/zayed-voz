"""Teste de limpeza da gravação de referência (ruído e eco): DeepFilterNet3 (MIT/Apache) x VoiceFixer (MIT).
Uso: modal run modal_limpeza_eval.py --pasta <dir com *.wav>"""
import modal

app = modal.App("zayed-voz-limpeza-eval")
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("torch==2.3.1", "torchaudio==2.3.1", "deepfilternet==0.5.6", "voicefixer==0.1.3", "soundfile", "librosa==0.9.2", "numpy==1.23.5", "matplotlib<3.9")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "PYTHONUTF8": "1"})
)


@app.function(gpu="L4", volumes={"/cache": cache}, timeout=1800, image=image)
def limpar(arquivos: dict) -> dict:
    import io, os, soundfile as sf, torch, librosa, numpy as np
    from df.enhance import enhance, init_df, load_audio, save_audio
    from voicefixer import VoiceFixer
    os.makedirs("/tmp/in", exist_ok=True)
    model, df_state, _ = init_df()
    vf = VoiceFixer()
    out = {}
    for nome, b in arquivos.items():
        src = f"/tmp/in/{nome}.wav"; open(src, "wb").write(b)
        audio, _ = load_audio(src, sr=df_state.sr())
        enh = enhance(model, df_state, audio)
        save_audio(f"/tmp/{nome}-df.wav", enh, df_state.sr())
        out[f"{nome}-deepfilter"] = open(f"/tmp/{nome}-df.wav", "rb").read()
        for m in (0, 1):
            vf.restore(input=src, output=f"/tmp/{nome}-vf{m}.wav", cuda=True, mode=m)
            out[f"{nome}-voicefixer{m}"] = open(f"/tmp/{nome}-vf{m}.wav", "rb").read()
    return out


@app.local_entrypoint()
def main(pasta: str):
    import pathlib
    p = pathlib.Path(pasta)
    r = limpar.remote({f.stem: f.read_bytes() for f in p.glob("*.wav") if "-" not in f.stem})
    for k, v in r.items():
        (p / f"{k}.wav").write_bytes(v); print("salvo", k)
