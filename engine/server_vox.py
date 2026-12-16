"""
Motor de voz do Zayed Voz, versão 2: VoxCPM2 (OpenBMB, licença Apache 2.0: uso comercial permitido).

Mesmo contrato do motor 1 (server.py), então o site não muda:
  GET  /health  -> situação do motor
  POST /tts     -> multipart: text, language, exaggeration, cfg_weight, temperature, ref (WAV da voz) ou voice_model
                   devolve audio/wav

Como clona com mais fidelidade:
  1. Limpa a gravação de referência (eco com WPE + ruído com DeepFilterNet), sem mudar o timbre.
  2. Transcreve os primeiros ~12 s (Whisper) e usa "clonagem completa": o modelo continua a fala a partir
     desse trecho e usa a gravação inteira (até 30 s) como referência de timbre.
  3. "Melhor de vários": gera algumas versões de cada trecho e entrega a mais parecida com a voz original
     (semelhança medida por um modelo de verificação de locutor).
Gravação limpa e transcrição ficam guardadas no volume pela impressão digital do arquivo.

Vozes treinadas no motor 1 (clonagem profissional do Chatterbox) são repassadas para ele (OLD_MOTOR_URL).
"""
import hashlib
import io
import json
import os
import re
import threading
import time

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import Response

TOKEN = os.environ.get("ENGINE_TOKEN", "")
MAX_CHARS = int(os.environ.get("ENGINE_MAX_CHARS", "5000"))
CHUNK = int(os.environ.get("ENGINE_CHUNK", "300"))
BEST_OF = int(os.environ.get("ENGINE_BEST_OF", "3"))  # versões por trecho em textos curtos
BEST_OF_LIMIT = int(os.environ.get("ENGINE_BEST_OF_LIMIT", "300"))  # acima disso, uma versão só (economiza GPU: ~2/3 do custo)
REF_CACHE = os.environ.get("REF_CACHE", "/cache/refs-v3")
OLD_MOTOR_URL = os.environ.get("OLD_MOTOR_URL", "").rstrip("/")
LANGS = {"ar", "da", "de", "el", "en", "es", "fi", "fr", "he", "hi", "it", "ja", "ko", "ms", "nl", "no", "pl", "pt", "ru", "sv", "sw", "tr", "zh"}
WHISPER_LANG = {"ar": "arabic", "da": "danish", "de": "german", "el": "greek", "en": "english", "es": "spanish", "fi": "finnish", "fr": "french",
                "he": "hebrew", "hi": "hindi", "it": "italian", "ja": "japanese", "ko": "korean", "ms": "malay", "nl": "dutch", "no": "norwegian",
                "pl": "polish", "pt": "portuguese", "ru": "russian", "sv": "swedish", "sw": "swahili", "tr": "turkish", "zh": "chinese"}
os.makedirs(REF_CACHE, exist_ok=True)

print("[motor2] carregando modelos...", flush=True)
t0 = time.time()
from voxcpm import VoxCPM
from transformers import pipeline
from speechbrain.inference.speaker import EncoderClassifier

from voxcpm.model.voxcpm2 import LoRAConfig

# Mesma configuração de LoRA do treino (modal_train_vox.py); sem voz treinada, o LoRA fica desligado.
LORA = {"enable_lm": True, "enable_dit": True, "enable_proj": False, "r": 32, "alpha": 32, "dropout": 0.0}
VOICES_DIR = os.environ.get("VOICES_DIR", "/cache/voices")
model = VoxCPM.from_pretrained("openbmb/VoxCPM2", load_denoiser=False, lora_config=LoRAConfig(**LORA))
model.set_lora_enabled(False)
lora_atual = None  # chave da voz treinada carregada agora
SR = model.tts_model.sample_rate
asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")
sv = EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir="/cache/hf/ecapa", run_opts={"device": "cuda"})
print(f"[motor2] pronto em {time.time() - t0:.0f}s (saída {SR} Hz)", flush=True)

gpu_lock = threading.Lock()
app = FastAPI(title="Zayed Voz - motor 2")


def check(auth):
    if TOKEN and auth != f"Bearer {TOKEN}":
        raise HTTPException(401, "senha do motor errada")


def split_text(text):
    sentences = re.split(r"(?<=[.!?…;:])\s+|\n+", text.strip())
    out, cur = [], ""
    for s in filter(None, (x.strip() for x in sentences)):
        while len(s) > CHUNK:
            cut = max(s.rfind(",", 0, CHUNK), s.rfind(" ", 0, CHUNK))
            cut = cut if cut > CHUNK // 3 else CHUNK
            if cur:
                out.append(cur); cur = ""
            out.append(s[:cut].strip()); s = s[cut:].strip(" ,")
        if cur and len(cur) + 1 + len(s) > CHUNK:
            out.append(cur); cur = s
        else:
            cur = f"{cur} {s}".strip()
    if cur:
        out.append(cur)
    return out


def embed(y16):
    """Impressão da voz (x-vector) de um áudio mono a 16 kHz."""
    with torch.inference_mode():
        e = sv.encode_batch(torch.from_numpy(np.asarray(y16, dtype=np.float32))[None].cuda()).squeeze()
    return torch.nn.functional.normalize(e, dim=-1)


def corta(y, sr, alvo=12.0, maxs=18.0):
    import librosa
    if len(y) <= maxs * sr:
        return y
    iv = librosa.effects.split(y, top_db=35)
    fins = [e for _, e in iv if alvo * sr * 0.6 <= e <= maxs * sr]
    return y[: (min(fins, key=lambda e: abs(e - alvo * sr)) if fins else int(alvo * sr))]


voices = {}  # key -> dict(prompt, prompt_text, ref, emb)


def prepare(data: bytes, language: str, clean: bool):
    """Limpa, corta e transcreve a referência (uma vez por arquivo; fica guardado no volume)."""
    import librosa
    key = hashlib.sha256(data).hexdigest()[:24] + ("c" if clean else "r") + language
    if key in voices:
        return voices[key]
    d = os.path.join(REF_CACHE, key)
    meta = os.path.join(d, "meta.json")
    if not os.path.exists(meta):
        os.makedirs(d, exist_ok=True)
        y, _ = librosa.load(io.BytesIO(data), sr=16000, mono=True)
        y = y[: 30 * 16000]
        sf.write(os.path.join(d, "orig.wav"), y, 16000)  # a voz como gravada: é com ela que as versões são comparadas
        if clean:
            try:
                from modal import Function
                limpo = Function.from_name(os.environ.get("MODAL_APP", "zayed-voz-motor2"), "limpar").remote(_wav(y, 16000))
                y, _ = librosa.load(io.BytesIO(limpo), sr=16000, mono=True)
            except Exception as e:  # sem limpeza, segue com a gravação original
                print("[motor2] limpeza falhou:", e, flush=True)
        y = y / (np.abs(y).max() + 1e-9) * 0.95
        p = corta(y, 16000)
        txt = asr(p.copy(), generate_kwargs={"language": WHISPER_LANG.get(language, "portuguese"), "task": "transcribe"})["text"].strip()
        sf.write(os.path.join(d, "ref.wav"), y, 16000)
        sf.write(os.path.join(d, "prompt.wav"), p, 16000)
        json.dump({"prompt_text": txt}, open(meta, "w"))
        try:
            import modal
            modal.Volume.from_name("zayed-voz-cache").commit()
        except Exception:
            pass
    info = json.load(open(meta))
    ref16, _ = sf.read(os.path.join(d, "orig.wav"), dtype="float32")
    v = {"prompt": os.path.join(d, "prompt.wav"), "prompt_text": info["prompt_text"], "ref": os.path.join(d, "ref.wav"), "emb": embed(ref16)}
    voices[key] = v
    if len(voices) > 64:
        voices.pop(next(iter(voices)))
    return v


def trained(key):
    """Voz treinada no motor 2: devolve as referências dela e liga o LoRA. None se a voz é do motor 1."""
    global lora_atual
    d = os.path.join(VOICES_DIR, key)
    if not os.path.exists(os.path.join(d, "voz.json")):
        try:
            import modal
            modal.Volume.from_name("zayed-voz-cache").reload()
        except Exception as e:
            print("[motor2] aviso ao recarregar o volume:", e, flush=True)
        if not os.path.exists(os.path.join(d, "voz.json")):
            return None
    info = json.load(open(os.path.join(d, "voz.json"), encoding="utf-8"))
    if info.get("lora") and os.path.exists(os.path.join(d, "lora_weights.safetensors")):
        if lora_atual != key:
            model.unload_lora(); model.load_lora(d); lora_atual = key
        model.set_lora_enabled(True)
    else:
        model.set_lora_enabled(False)
    ck = "treinada:" + key
    if ck not in voices:
        ref16, _ = sf.read(os.path.join(d, "ref.wav"), dtype="float32")
        voices[ck] = {"prompt": os.path.join(d, "prompt.wav"), "prompt_text": info["prompt_text"], "ref": os.path.join(d, "ref.wav"), "emb": embed(ref16)}
    return voices[ck]


def _wav(y, sr):
    b = io.BytesIO(); sf.write(b, y, sr, format="WAV", subtype="PCM_16"); return b.getvalue()


def gerar(v, chunk, n, cfg, notas):
    import librosa
    best, best_s, todas = None, -2.0, []
    for i in range(n):
        wav = model.generate(text=chunk, prompt_wav_path=v["prompt"], prompt_text=v["prompt_text"], reference_wav_path=v["ref"],
                             cfg_value=cfg, inference_timesteps=10, retry_badcase=True)
        wav = np.asarray(wav, dtype=np.float32)
        if n == 1:
            return wav
        s = float((embed(librosa.resample(wav, orig_sr=SR, target_sr=16000)) * v["emb"]).sum())
        todas.append(round(s, 3))
        if s > best_s:
            best, best_s = wav, s
    notas.append(todas)
    return best


@app.get("/health")
def health(authorization: str | None = Header(default=None)):
    check(authorization)
    return {"model": "voxcpm2", "device": "cuda", "gpu": torch.cuda.get_device_name(0), "languages": sorted(LANGS), "sample_rate": SR, "best_of": BEST_OF}


@app.post("/tts")
def tts(
    text: str = Form(...),
    language: str = Form("pt"),
    exaggeration: float = Form(0.5),
    cfg_weight: float = Form(0.5),
    temperature: float = Form(0.6),
    clean: int = Form(1),
    best_of: int | None = Form(None),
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

    if voice_model and not re.fullmatch(r"[a-z0-9-]{6,64}", voice_model):
        raise HTTPException(400, "voz treinada inválida")
    tv = None
    if voice_model:
        with gpu_lock:
            tv = trained(voice_model)
    if voice_model and tv is None:  # voz treinada no motor 1 (Chatterbox): repassa para ele
        if not OLD_MOTOR_URL:
            raise HTTPException(404, "voz treinada não encontrada")
        import httpx
        r = httpx.post(f"{OLD_MOTOR_URL}/tts", data={"text": text, "language": language, "exaggeration": exaggeration, "cfg_weight": cfg_weight,
                                                      "temperature": temperature, "voice_model": voice_model},
                       headers={"Authorization": f"Bearer {TOKEN}"} if TOKEN else {}, timeout=900)
        if r.status_code != 200:
            raise HTTPException(r.status_code, r.text[:300])
        return Response(r.content, media_type="audio/wav")

    data = b"" if tv else (ref.file.read() if ref else b"")
    if not tv and len(data) < 1000:
        raise HTTPException(400, "gravação de referência vazia")
    cfg = 2.0  # o "cfg_weight" do motor 1 (0 a 1) vira um ajuste leve em volta do padrão do VoxCPM2
    if cfg_weight is not None:
        cfg = round(1.6 + min(1.0, max(0.0, cfg_weight)) * 0.8, 2)
    n = best_of if best_of is not None else (BEST_OF if len(text) <= BEST_OF_LIMIT else 1)
    n = max(1, min(5, n))
    with gpu_lock:
        if tv:
            v = trained(voice_model)
        else:
            model.set_lora_enabled(False)
            v = prepare(data, language, bool(clean))
        gap = np.zeros(int(SR * 0.18), dtype=np.float32)
        pieces, notas = [], []
        for chunk in split_text(text):
            pieces += [gerar(v, chunk, n, cfg, notas), gap]
        torch.cuda.empty_cache()
    audio = np.concatenate(pieces[:-1])
    audio = audio / max(1.0, float(np.abs(audio).max()) / 0.98)
    return Response(_wav(audio, SR), media_type="audio/wav", headers={"X-Semelhanca": json.dumps(notas)})
