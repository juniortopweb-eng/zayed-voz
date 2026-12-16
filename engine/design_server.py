"""
Motor de design de voz do Zayed Voz: cria uma voz nova a partir de uma descrição.

Usa o Parler-TTS Multilingual (Hugging Face, licença Apache 2.0: uso comercial permitido), que gera fala
seguindo uma descrição em inglês (gênero, tom, ritmo, expressividade, qualidade da gravação).
A amostra gerada vira a gravação de referência da voz, e o motor principal (Chatterbox) fala qualquer texto com ela.

Roda separado do motor principal porque usa outra versão da biblioteca transformers.

  GET  /health
  POST /design  -> form: description (inglês), text (a amostra, no idioma da voz), seed -> audio/wav

Uso:
  ENGINE_TOKEN=uma-senha-longa uvicorn design_server:app --host 0.0.0.0 --port 8801
"""
import io
import os
import threading

import soundfile as sf
import torch
from fastapi import FastAPI, Form, Header, HTTPException
from fastapi.responses import Response
from parler_tts import ParlerTTSForConditionalGeneration
from transformers import AutoTokenizer

TOKEN = os.environ.get("ENGINE_TOKEN", "")
REPO = os.environ.get("DESIGN_MODEL", "parler-tts/parler-tts-mini-multilingual-v1.1")
DEVICE = os.environ.get("ENGINE_DEVICE") or ("cuda" if torch.cuda.is_available() else "cpu")
if DEVICE == "cpu":
    torch.set_num_threads(int(os.environ.get("ENGINE_THREADS", max(1, (os.cpu_count() or 2) // 2))))

print(f"[design] carregando {REPO} em {DEVICE}...", flush=True)
model = ParlerTTSForConditionalGeneration.from_pretrained(REPO).to(DEVICE)
tokenizer = AutoTokenizer.from_pretrained(REPO)
description_tokenizer = AutoTokenizer.from_pretrained(model.config.text_encoder._name_or_path)
SR = model.config.sampling_rate
lock = threading.Lock()
print("[design] pronto", flush=True)

app = FastAPI(title="Zayed Voz - design de voz")


def check(auth: str | None):
    if TOKEN and auth != f"Bearer {TOKEN}":
        raise HTTPException(401, "senha do motor errada")


@app.get("/health")
def health(authorization: str | None = Header(default=None)):
    check(authorization)
    return {"model": REPO, "device": DEVICE, "sample_rate": SR}


@app.post("/design")
def design(
    description: str = Form(...),
    text: str = Form(...),
    seed: int = Form(0),
    authorization: str | None = Header(default=None),
):
    check(authorization)
    description, text = description.strip()[:600], text.strip()[:400]
    if len(description) < 10 or len(text) < 5:
        raise HTTPException(400, "descrição ou texto curto demais")
    with lock:
        torch.manual_seed(seed or int.from_bytes(os.urandom(4), "little"))
        d = description_tokenizer(description, return_tensors="pt").to(DEVICE)
        p = tokenizer(text, return_tensors="pt").to(DEVICE)
        with torch.inference_mode():
            gen = model.generate(input_ids=d.input_ids, attention_mask=d.attention_mask,
                                 prompt_input_ids=p.input_ids, prompt_attention_mask=p.attention_mask,
                                 do_sample=True, temperature=1.0)
        audio = gen.to(torch.float32).cpu().numpy().squeeze()
        if DEVICE == "cuda":
            torch.cuda.empty_cache()
    buf = io.BytesIO()
    sf.write(buf, audio, SR, format="WAV", subtype="PCM_16")
    return Response(buf.getvalue(), media_type="audio/wav")
