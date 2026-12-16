"""
Motor de criação de voz do Zayed Voz na Modal (Parler-TTS, GPU serverless: cobra por segundo e desliga sozinho).

Usa a mesma senha do motor de clonagem (segredo zayed-voz-engine).
Publicar (a partir desta pasta):
  modal deploy modal_design.py

Coloque o endereço mostrado (https://...modal.run) em Administração › Ajustes › "Endereço do motor de criação de voz".
"""
import modal

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "libsndfile1")
    .pip_install("git+https://github.com/huggingface/parler-tts.git", "fastapi>=0.115", "python-multipart>=0.0.9", "soundfile>=0.12", "sentencepiece==0.2.0")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "ENGINE_DEVICE": "cuda"})
    .add_local_file("design_server.py", "/root/design_server.py")
)

cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)

app = modal.App("zayed-voz-design")


@app.function(
    image=image,
    gpu="L4",
    volumes={"/cache": cache},
    secrets=[modal.Secret.from_name("zayed-voz-engine")],
    scaledown_window=300,  # desliga depois de 5 minutos sem pedidos
    timeout=900,
    max_containers=1,
)
@modal.concurrent(max_inputs=8)
@modal.asgi_app()
def design():
    import sys

    sys.path.insert(0, "/root")
    from design_server import app as api

    cache.commit()
    return api
