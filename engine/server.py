"""
Motor de voz do Zayed Voz.

Roda o modelo aberto Chatterbox Multilingual (Resemble AI, licença MIT: uso comercial permitido)
numa GPU NVIDIA e responde ao painel (Node) por HTTP:

  GET  /health  -> situação do motor
  POST /tts     -> multipart: text, language, exaggeration, cfg_weight, temperature, ref (WAV da voz)
                   devolve audio/wav

Clonagem é "zero-shot": não há treino. A gravação de referência (10 a 30 s) vai junto em cada pedido,
e as características da voz ficam em cache pela impressão digital do arquivo.

Uso:
  ENGINE_TOKEN=uma-senha-longa uvicorn server:app --host 0.0.0.0 --port 8800
"""
import hashlib
import io
import os
import re
import tempfile
import threading
import time
from collections import OrderedDict

import soundfile as sf
import torch
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import Response

from chatterbox.mtl_tts import ChatterboxMultilingualTTS

TOKEN = os.environ.get("ENGINE_TOKEN", "")
DEVICE = os.environ.get("ENGINE_DEVICE") or ("cuda" if torch.cuda.is_available() else ("mps" if torch.backends.mps.is_available() else "cpu"))
MAX_CHARS = int(os.environ.get("ENGINE_MAX_CHARS", "5000"))
CHUNK = int(os.environ.get("ENGINE_CHUNK", "280"))  # caracteres por trecho (o modelo vai melhor com frases curtas)
LANGS = {"ar", "da", "de", "el", "en", "es", "fi", "fr", "he", "hi", "it", "ja", "ko", "ms", "nl", "no", "pl", "pt", "ru", "sv", "sw", "tr", "zh"}

if DEVICE == "cpu":
    # No processador: um fio por núcleo físico rende mais que usar os núcleos virtuais.
    torch.set_num_threads(int(os.environ.get("ENGINE_THREADS", max(1, (os.cpu_count() or 2) // 2))))

print(f"[motor] carregando o modelo em {DEVICE}...", flush=True)
t0 = time.time()


def load_lean(device):
    """Carrega o modelo peça por peça, copiando cada peso direto para o lugar.
    O carregamento padrão lê todos os pesos de uma vez e fica com duas cópias na memória;
    assim o pico cai quase pela metade, o que permite rodar em PCs com pouca memória livre."""
    import gc
    from pathlib import Path
    from huggingface_hub import snapshot_download
    import json
    from chatterbox.mtl_tts import REPO_ID, Conditionals, MTLTokenizer, S3Gen, T3, T3Config, VoiceEncoder

    ckpt = Path(snapshot_download(repo_id=REPO_ID, allow_patterns=["ve.pt", "t3_mtl23ls_v2.safetensors", "s3gen.pt", "grapheme_mtl_merged_expanded_v1.json", "conds.pt", "Cangjie5_TC.json"]))

    def fill(module, items):
        params = dict(module.state_dict(keep_vars=True))
        seen = set()
        with torch.no_grad():
            for k, t in items:
                if k in params:
                    params[k].data.copy_(t)
                    seen.add(k)
                del t
        missing = set(params) - seen
        if missing:
            raise RuntimeError(f"pesos faltando: {sorted(missing)[:5]}")

    def st_items(path):
        # Lê um tensor de cada vez do arquivo, sem mapear o arquivo inteiro na memória.
        dtypes = {"F32": torch.float32, "F16": torch.float16, "BF16": torch.bfloat16, "I64": torch.int64, "I32": torch.int32}
        with open(path, "rb") as fh:
            n = int.from_bytes(fh.read(8), "little")
            header = json.loads(fh.read(n))
            base = 8 + n
            for k, info in header.items():
                if k == "__metadata__":
                    continue
                a, b = info["data_offsets"]
                fh.seek(base + a)
                buf = bytearray(fh.read(b - a))
                yield k, torch.frombuffer(buf, dtype=dtypes[info["dtype"]]).reshape(info["shape"])

    def pt_items(path):
        state = torch.load(path, map_location="cpu", weights_only=True)
        for k in list(state.keys()):
            yield k, state.pop(k)

    ve = VoiceEncoder()
    fill(ve, pt_items(ckpt / "ve.pt"))
    ve.to(device).eval()
    gc.collect()

    t3 = T3(T3Config.multilingual())
    fill(t3, st_items(ckpt / "t3_mtl23ls_v2.safetensors"))
    t3.to(device).eval()
    gc.collect()

    s3gen = S3Gen()
    fill(s3gen, pt_items(ckpt / "s3gen.pt"))
    s3gen.to(device).eval()
    gc.collect()

    tokenizer = MTLTokenizer(str(ckpt / "grapheme_mtl_merged_expanded_v1.json"))
    conds = Conditionals.load(ckpt / "conds.pt", map_location="cpu").to(device) if (ckpt / "conds.pt").exists() else None
    return ChatterboxMultilingualTTS(t3, s3gen, ve, tokenizer, device, conds=conds)


model = load_lean(DEVICE) if DEVICE == "cpu" or os.environ.get("ENGINE_LEAN") == "1" else ChatterboxMultilingualTTS.from_pretrained(device=DEVICE)
print(f"[motor] pronto em {time.time() - t0:.0f}s", flush=True)

# Uma geração por vez na GPU (evita estourar a memória); os pedidos esperam na fila.
gpu_lock = threading.Lock()
REF_DIR = os.path.join(tempfile.gettempdir(), "zayed-voz-refs")
os.makedirs(REF_DIR, exist_ok=True)
# Cache das características da voz (conditionals) por arquivo de referência + expressividade.
cond_cache: "OrderedDict[str, object]" = OrderedDict()
CACHE_MAX = 64

app = FastAPI(title="Zayed Voz - motor")

# ---------- vozes treinadas (clonagem profissional, modal_train.py) ----------
VOICES_DIR = os.environ.get("VOICES_DIR", "/cache/voices")
peft_model = None  # LoRA aplicado sobre o modelo; ligado só para vozes treinadas
pro_conds: "OrderedDict[str, object]" = OrderedDict()


def use_trained_voice(key: str):
    """Liga o ajuste fino (LoRA) da voz e devolve as características dela. key=None desliga."""
    global peft_model
    if key is None:
        if peft_model is not None:
            peft_model.base_model.disable_adapter_layers()
        return None
    d = os.path.join(VOICES_DIR, key)
    if not os.path.exists(os.path.join(d, "adapter_model.safetensors")):
        reload = getattr(app.state, "reload_volume", None)
        if reload:
            reload()
        if not os.path.exists(os.path.join(d, "adapter_model.safetensors")):
            raise HTTPException(404, "voz treinada não encontrada")
    from peft import PeftModel

    if peft_model is None:
        peft_model = PeftModel.from_pretrained(model.t3.tfmr, d, adapter_name=key)
    elif key not in peft_model.peft_config:
        peft_model.load_adapter(d, adapter_name=key)
    peft_model.set_adapter(key)
    peft_model.base_model.enable_adapter_layers()
    if key not in pro_conds:
        from chatterbox.mtl_tts import Conditionals

        pro_conds[key] = Conditionals.load(os.path.join(d, "conds.pt"), map_location="cpu").to(DEVICE)
        if len(pro_conds) > 32:
            pro_conds.popitem(last=False)
    return pro_conds[key]


def check(auth: str | None):
    if TOKEN and auth != f"Bearer {TOKEN}":
        raise HTTPException(401, "senha do motor errada")


def split_text(text: str) -> list[str]:
    """Quebra em frases e junta em trechos de até CHUNK caracteres."""
    sentences = re.split(r"(?<=[.!?…;:])\s+|\n+", text.strip())
    out, cur = [], ""
    for s in filter(None, (x.strip() for x in sentences)):
        while len(s) > CHUNK:  # frase gigante: corta na vírgula ou no espaço
            cut = max(s.rfind(",", 0, CHUNK), s.rfind(" ", 0, CHUNK))
            cut = cut if cut > CHUNK // 3 else CHUNK
            if cur:
                out.append(cur)
                cur = ""
            out.append(s[:cut].strip())
            s = s[cut:].strip(" ,")
        if cur and len(cur) + 1 + len(s) > CHUNK:
            out.append(cur)
            cur = s
        else:
            cur = f"{cur} {s}".strip()
    if cur:
        out.append(cur)
    return out


def conditionals_for(ref_path: str, key: str, exaggeration: float):
    ck = f"{key}:{exaggeration:.2f}"
    if ck in cond_cache:
        cond_cache.move_to_end(ck)
        return cond_cache[ck]
    model.prepare_conditionals(ref_path, exaggeration=exaggeration)
    cond_cache[ck] = model.conds
    if len(cond_cache) > CACHE_MAX:
        cond_cache.popitem(last=False)
    return model.conds


@app.get("/health")
def health(authorization: str | None = Header(default=None)):
    check(authorization)
    info = {"model": "chatterbox-multilingual", "device": DEVICE, "languages": sorted(LANGS), "sample_rate": model.sr}
    if DEVICE == "cuda":
        info["gpu"] = torch.cuda.get_device_name(0)
        info["vram_gb"] = round(torch.cuda.get_device_properties(0).total_memory / 1e9, 1)
    return info


@app.post("/tts")
def tts(
    text: str = Form(...),
    language: str = Form("pt"),
    exaggeration: float = Form(0.5),
    cfg_weight: float = Form(0.5),
    temperature: float = Form(0.6),
    ref: UploadFile | None = File(None),
    voice_model: str | None = Form(None),
    authorization: str | None = Header(default=None),
):
    check(authorization)
    text = text.strip()
    if not text:
        raise HTTPException(400, "texto vazio")
    if len(text) > MAX_CHARS:
        raise HTTPException(400, f"texto maior que {MAX_CHARS} caracteres")
    if language not in LANGS:
        raise HTTPException(400, "idioma não suportado")
    exaggeration = min(2.0, max(0.25, exaggeration))
    cfg_weight = min(1.0, max(0.0, cfg_weight))
    temperature = min(1.5, max(0.05, temperature))

    if voice_model:
        if not re.fullmatch(r"[a-z0-9-]{6,64}", voice_model):
            raise HTTPException(400, "voz treinada inválida")
    else:
        data = ref.file.read() if ref else b""
        if len(data) < 1000:
            raise HTTPException(400, "gravação de referência vazia")
        key = hashlib.sha256(data).hexdigest()[:24]
        ref_path = os.path.join(REF_DIR, f"{key}.wav")
        if not os.path.exists(ref_path):
            with open(ref_path, "wb") as f:
                f.write(data)

    pieces = []
    gap = torch.zeros(1, int(model.sr * 0.18))  # pausa curta entre trechos
    with gpu_lock:
        if voice_model:
            model.conds = use_trained_voice(voice_model)
        else:
            use_trained_voice(None)
            model.conds = conditionals_for(ref_path, key, exaggeration)
        for i, chunk in enumerate(split_text(text)):
            with torch.inference_mode():
                wav = model.generate(chunk, language_id=language, cfg_weight=cfg_weight, temperature=temperature, exaggeration=exaggeration)
            pieces.append(wav.detach().cpu())
            pieces.append(gap)
        if DEVICE == "cuda":
            torch.cuda.empty_cache()
    audio = torch.cat(pieces[:-1], dim=-1)
    buf = io.BytesIO()
    sf.write(buf, audio.squeeze(0).numpy(), model.sr, format="WAV", subtype="PCM_16")
    return Response(buf.getvalue(), media_type="audio/wav")
