"""
Motor de voz 3 do Zayed Voz na Modal: o mesmo VoxCPM2 do motor 2, rodando no Nano-vLLM (~3x mais rápido).
Gera vários trechos e o "melhor de 5" ao mesmo tempo (server_nano.py).

Publicar (a partir desta pasta):
  modal deploy modal_nano.py

Usa a função de limpeza do motor 2 (modal_vox.py), então o motor 2 continua publicado.
Depois coloque o endereço que a Modal mostrar em Administração › Ajustes › "Endereço do motor".
"""
import modal

cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
app = modal.App("zayed-voz-motor3")

image = (
    modal.Image.from_registry("nvidia/cuda:12.6.3-devel-ubuntu22.04", add_python="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("torch==2.7.1", "torchaudio==2.7.1", index_url="https://download.pytorch.org/whl/cu126")
    .pip_install("packaging", "ninja", "psutil", "wheel", "setuptools")
    .run_commands("pip install flash-attn==2.8.3 --no-build-isolation")
    .pip_install("nano-vllm-voxcpm==2.0.5", "soundfile", "librosa", "transformers>=4.51", "speechbrain>=1.0.3",
                 "fastapi>=0.115", "python-multipart>=0.0.9", "httpx")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True", "PYTHONUTF8": "1",
          "OLD_MOTOR_URL": "https://juniortopweb--zayed-voz-motor-motor.us-east.modal.run", "LIMPEZA_APP": "zayed-voz-motor2",
          "MOTOR2_URL": "https://juniortopweb--zayed-voz-motor2-motor.us-east.modal.run"})
    .add_local_file("server_nano.py", "/root/server_nano.py")
)


@app.function(
    image=image,
    gpu="L4",
    volumes={"/cache": cache},
    secrets=[modal.Secret.from_name("zayed-voz-engine")],
    scaledown_window=120,  # desliga depois de 2 min parado
    timeout=1800,
    max_containers=1,
)
@modal.concurrent(max_inputs=16)
@modal.asgi_app()
def motor():
    import sys
    sys.path.insert(0, "/root")
    from server_nano import app as api
    return api
