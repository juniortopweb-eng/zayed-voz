# Motor de voz do Zayed Voz em contêiner, para servidores com GPU NVIDIA (RunPod, Vast.ai, servidor dedicado).
# docker build -t zayed-voz-motor .
# docker run --gpus all -p 8800:8800 -e ENGINE_TOKEN=uma-senha-longa -v hf-cache:/root/.cache/huggingface zayed-voz-motor
FROM pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libsndfile1 git && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py .

ENV ENGINE_DEVICE=cuda
EXPOSE 8800
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8800", "--workers", "1"]
