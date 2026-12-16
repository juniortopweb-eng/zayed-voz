"""
Motor de voz do Zayed Voz na Modal (GPU serverless: cobra por segundo e desliga sozinho quando fica parado).

Publicar (a partir desta pasta):
  modal secret create zayed-voz-engine ENGINE_TOKEN=uma-senha-longa
  modal deploy modal_app.py

A Modal mostra o endereço do motor (https://...modal.run). Coloque esse endereço e a mesma senha em
Administração › Ajustes do Zayed Voz ("Endereço do motor" e "Senha do motor").
"""
import modal

GPU = "L4"  # 24 GB, das mais baratas que rodam bem o modelo

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1")
    .pip_install("chatterbox-tts==0.1.7", "fastapi>=0.115", "python-multipart>=0.0.9", "soundfile>=0.12", "peft>=0.13")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "ENGINE_DEVICE": "cuda"})
    .add_local_file("server.py", "/root/server.py")
)

# O modelo (~3,2 GB) fica guardado aqui, para não ser baixado de novo a cada vez que a máquina liga.
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)

app = modal.App("zayed-voz-motor")


@app.function(
    image=image,
    gpu=GPU,
    volumes={"/cache": cache},
    secrets=[modal.Secret.from_name("zayed-voz-engine")],
    scaledown_window=300,  # desliga depois de 5 minutos sem pedidos (para de cobrar)
    timeout=900,
    max_containers=1,  # no máximo 1 GPU ligada: limita o gasto
)
@modal.concurrent(max_inputs=8)  # o motor atende um pedido por vez; os outros esperam na fila
@modal.asgi_app()
def motor():
    import sys

    sys.path.insert(0, "/root")
    from server import app as api  # carrega o modelo na GPU

    cache.commit()  # guarda o modelo baixado para a próxima vez

    def reload_volume():  # vozes treinadas novas aparecem sem reiniciar
        try:
            cache.reload()
        except Exception as e:
            print("[motor] aviso ao recarregar o volume:", e, flush=True)

    api.state.reload_volume = reload_volume
    return api
