"""
Motor de voz 2 do Zayed Voz na Modal: VoxCPM2 + limpeza da gravação + "melhor de vários" (server_vox.py).

Publicar (a partir desta pasta):
  modal deploy modal_vox.py

Depois coloque o endereço que a Modal mostrar em Administração › Ajustes › "Endereço do motor"
(a senha é a mesma do motor 1, do segredo zayed-voz-engine). O motor 1 (modal_app.py) continua
publicado para atender as vozes treinadas nele.
"""
import modal

GPU = "L4"
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
app = modal.App("zayed-voz-motor2")

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("voxcpm==2.0.3", "soundfile", "librosa", "transformers", "accelerate", "fastapi>=0.115", "python-multipart>=0.0.9", "httpx", "speechbrain>=1.0.3")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "PYTHONUTF8": "1",
          "OLD_MOTOR_URL": "https://juniortopweb--zayed-voz-motor-motor.us-east.modal.run", "MODAL_APP": "zayed-voz-motor2"})
    .add_local_file("server_vox.py", "/root/server_vox.py")
)

# Limpeza da gravação (eco: WPE; ruído: DeepFilterNet). Precisa de outra versão do torch, então roda à parte.
limpeza_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("torch==2.3.1", "torchaudio==2.3.1", "deepfilternet==0.5.6", "soundfile", "librosa==0.9.2", "numpy==1.23.5",
                 "nara_wpe==0.0.9", "scipy<1.12")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "LANG": "C.UTF-8", "PYTHONUTF8": "1"})
)


@app.function(image=limpeza_image, cpu=4, memory=4096, timeout=300, scaledown_window=120)
def limpar(wav: bytes) -> bytes:
    """Tira eco e ruído de fundo da gravação sem recriar a voz (o timbre fica). Entra e sai WAV 16 kHz mono."""
    import io, numpy as np, soundfile as sf, librosa, torch
    from df.enhance import enhance, init_df
    from nara_wpe.wpe import wpe
    from nara_wpe.utils import stft, istft
    x, _ = librosa.load(io.BytesIO(wav), sr=16000, mono=True)
    Y = stft(x[None], size=512, shift=128).transpose(2, 0, 1)
    Z = wpe(Y, taps=10, delay=3, iterations=5, statistics_mode="full").transpose(1, 2, 0)
    x = istft(Z, size=512, shift=128)[0][: len(x)]
    model, st, _ = init_df()
    y48 = librosa.resample(x, orig_sr=16000, target_sr=st.sr())
    e = enhance(model, st, torch.from_numpy(y48[None]).float()).numpy()[0]
    y = librosa.resample(e, orig_sr=st.sr(), target_sr=16000)
    y = y / (np.abs(y).max() + 1e-9) * 0.95
    b = io.BytesIO(); sf.write(b, y.astype(np.float32), 16000, format="WAV", subtype="PCM_16")
    return b.getvalue()


@app.function(
    image=image,
    gpu=GPU,
    volumes={"/cache": cache},
    secrets=[modal.Secret.from_name("zayed-voz-engine")],
    scaledown_window=120,  # desliga depois de 2 min parado (parada = GPU paga sem uso)
    timeout=1800,
    max_containers=1,
)
@modal.concurrent(max_inputs=8)
@modal.asgi_app()
def motor():
    import sys
    sys.path.insert(0, "/root")
    from server_vox import app as api
    try:
        cache.commit()
    except Exception as e:
        print("[motor2] aviso ao salvar o volume:", e, flush=True)
    return api
