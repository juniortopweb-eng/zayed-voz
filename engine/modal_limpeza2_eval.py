"""Teste 2 de limpeza da gravação de referência: tirar eco/ruído SEM mudar o timbre.
Variações: WPE (tira eco, filtro linear) + DeepFilterNet; VoiceFixer com equalização de volta para o
timbre original; mistura VoiceFixer + original. Também mede a semelhança (ECAPA) de clones com a voz original.
Uso: modal run modal_limpeza2_eval.py::main --pasta <dir> --nome ibra
     modal run modal_limpeza2_eval.py::medir --pasta <dir> --ref ibra.wav"""
import modal

app = modal.App("zayed-voz-limpeza2-eval")
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("torch==2.3.1", "torchaudio==2.3.1", "deepfilternet==0.5.6", "voicefixer==0.1.3", "soundfile",
                 "librosa==0.9.2", "numpy==1.23.5", "matplotlib<3.9", "nara_wpe==0.0.9", "scipy<1.12", "speechbrain==1.0.0", "huggingface_hub<0.26")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "PYTHONUTF8": "1"})
)


def _ltas(x, sr, n=2048):
    import numpy as np, librosa
    S = np.abs(librosa.stft(x, n_fft=n, hop_length=n // 4)) ** 2
    e = S.sum(0); keep = e > np.percentile(e, 40)  # só trechos com fala
    return np.sqrt(S[:, keep].mean(1) + 1e-12)


def _eq_match(x, alvo, sr, n=2048):
    """Aplica em x a 'cor' (espectro médio) de alvo, suavizada — devolve o timbre sem trazer o eco de volta."""
    import numpy as np, librosa
    from scipy.ndimage import uniform_filter1d
    g = _ltas(alvo, sr, n) / _ltas(x, sr, n)
    g = np.exp(uniform_filter1d(np.log(g), 9))
    g = np.clip(g, 0.25, 4.0)
    D = librosa.stft(x, n_fft=n, hop_length=n // 4)
    y = librosa.istft(D * g[:, None], hop_length=n // 4, length=len(x))
    return y / (np.abs(y).max() + 1e-9) * 0.95


@app.function(gpu="L4", volumes={"/cache": cache}, timeout=1800, image=image)
def limpar(nome: str, b: bytes) -> dict:
    import os, io, numpy as np, soundfile as sf, librosa, torch
    from df.enhance import enhance, init_df
    from voicefixer import VoiceFixer
    from nara_wpe.wpe import wpe
    from nara_wpe.utils import stft, istft
    SR = 24000
    open("/tmp/in.wav", "wb").write(b)
    x, _ = librosa.load("/tmp/in.wav", sr=SR, mono=True)
    out = {}

    def put(k, y, sr=SR):
        bio = io.BytesIO(); sf.write(bio, (y / (np.abs(y).max() + 1e-9) * 0.95).astype(np.float32), sr, format="WAV"); out[f"{nome}-{k}"] = bio.getvalue()

    # 1) WPE: tira o eco da sala com filtro linear (não recria a voz, então o timbre fica)
    Y = stft(x[None], size=512, shift=128).transpose(2, 0, 1)
    Z = wpe(Y, taps=10, delay=3, iterations=5, statistics_mode="full").transpose(1, 2, 0)
    xw = istft(Z, size=512, shift=128)[0][: len(x)]
    put("wpe", xw)

    # 2) WPE + DeepFilterNet (eco + ruído)
    model, st, _ = init_df()
    def dfn(y):
        y48 = librosa.resample(y, orig_sr=SR, target_sr=st.sr())
        e = enhance(model, st, torch.from_numpy(y48[None]).float()).numpy()[0]
        return librosa.resample(e, orig_sr=st.sr(), target_sr=SR)
    xwd = dfn(xw)
    put("wpe-df", xwd)

    # 3) VoiceFixer, depois equalizado de volta para a cor da voz original
    vf = VoiceFixer()
    vf.restore(input="/tmp/in.wav", output="/tmp/vf.wav", cuda=True, mode=0)
    v, _ = librosa.load("/tmp/vf.wav", sr=SR, mono=True)
    v = v[: len(x)] if len(v) >= len(x) else np.pad(v, (0, len(x) - len(v)))
    put("vf-eq", _eq_match(v, xwd, SR))  # cor tirada da versão sem eco, para não trazer o eco junto

    # 4) Mistura 60% VoiceFixer + 40% (WPE+DeepFilter): textura limpa com o timbre real
    a = v / (np.sqrt((v ** 2).mean()) + 1e-9); c = xwd / (np.sqrt((xwd ** 2).mean()) + 1e-9)
    put("mix", 0.6 * a + 0.4 * c)
    return out


@app.function(gpu="L4", volumes={"/cache": cache}, timeout=900, image=image)
def similar(ref: bytes, arquivos: dict) -> dict:
    import io, torch, librosa, numpy as np
    from speechbrain.inference.speaker import EncoderClassifier
    enc = EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir="/cache/hf/ecapa", run_opts={"device": "cuda"})
    def emb(b):
        y, _ = librosa.load(io.BytesIO(b), sr=16000, mono=True)
        return enc.encode_batch(torch.from_numpy(y)[None].cuda()).squeeze().cpu()
    r = emb(ref)
    return {k: float(torch.nn.functional.cosine_similarity(r, emb(v), dim=0)) for k, v in arquivos.items()}


@app.local_entrypoint()
def main(pasta: str, nome: str):
    import pathlib
    p = pathlib.Path(pasta)
    for k, v in limpar.remote(nome, (p / f"{nome}.wav").read_bytes()).items():
        (p / f"{k}.wav").write_bytes(v); print("salvo", k)


@app.local_entrypoint()
def medir(pasta: str, ref: str, padrao: str = "clone-*.wav"):
    import pathlib
    p = pathlib.Path(pasta)
    r = similar.remote((p / ref).read_bytes(), {f.name: f.read_bytes() for f in sorted(p.glob(padrao))})
    for k, v in sorted(r.items(), key=lambda kv: -kv[1]):
        print(f"{k:40s} {v:.3f}")
