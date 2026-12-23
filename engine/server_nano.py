"""
Motor de voz do Zayed Voz, versão 3: o mesmo VoxCPM2 do motor 2, rodando no Nano-vLLM (nano-vllm-voxcpm, MIT),
cerca de 3× mais rápido. Mesmo contrato do motor 1 e 2 (o site não muda):
  GET  /health  -> situação do motor
  POST /stt     -> multipart: audio, language -> {text, seconds} (transcrição com Whisper)
  POST /tts     -> multipart: text, language, exaggeration, cfg_weight, temperature, ref (WAV) ou voice_model -> audio/wav

O que faz em cada pedido:
  1. Referência nova: limpa (função `limpar` do motor 2: eco com WPE + ruído com DeepFilterNet), corta os primeiros
     ~12 s e transcreve (Whisper). Fica guardado no volume pela impressão digital do arquivo (mesmo cache do motor 2).
  2. Gera todos os trechos do texto AO MESMO TEMPO (a GPU processa vários em lote).
  3. "Melhor de 5" em textos curtos: 5 versões em paralelo e entrega a mais parecida com a voz original (ECAPA).
Vozes treinadas no motor 2 (LoRA) entram como adaptador; as do motor 1 (Chatterbox) são repassadas a ele.
"""
import asyncio
import contextlib
import hashlib
import io
import json
import os
import re
import time

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import Response

TOKEN = os.environ.get("ENGINE_TOKEN", "")
MAX_CHARS = int(os.environ.get("ENGINE_MAX_CHARS", "5000"))
CHUNK = int(os.environ.get("ENGINE_CHUNK", "300"))
BEST_OF = int(os.environ.get("ENGINE_BEST_OF", "5"))
BEST_OF_LIMIT = int(os.environ.get("ENGINE_BEST_OF_LIMIT", "300"))
TEMPERATURE = float(os.environ.get("ENGINE_TEMPERATURE", "0.9"))
# Clareza: o Whisper ouve cada versão, vence a que fala as palavras certas (pesando o final) e o resto embolado depois
# da última palavra é cortado. Textos longos (acima de BEST_OF_LIMIT) usam CLAREZA_N versões por trecho.
CLAREZA = os.environ.get("ENGINE_CLAREZA", "1") == "1"
CLAREZA_N = int(os.environ.get("ENGINE_CLAREZA_N", "3"))
# Corte depois da última palavra: desligado. O Whisper "completa" a palavra cortada e não percebe que a sílaba final sumiu.
CORTA_FIM = os.environ.get("ENGINE_CORTA_FIM", "0") == "1"
REF_CACHE = os.environ.get("REF_CACHE", "/cache/refs-v3")
VOICES_DIR = os.environ.get("VOICES_DIR", "/cache/voices")
OLD_MOTOR_URL = os.environ.get("OLD_MOTOR_URL", "").rstrip("/")
MOTOR2_URL = os.environ.get("MOTOR2_URL", "").rstrip("/")
# LoRA no Nano-vLLM: o kernel Triton dele não compilou na L4 (2.0.5). Desligado, vozes treinadas com LoRA vão para o motor 2.
NANO_LORA = os.environ.get("NANO_LORA", "0") == "1"
LIMPEZA_APP = os.environ.get("LIMPEZA_APP", "zayed-voz-motor2")
LANGS = {"ar", "da", "de", "el", "en", "es", "fi", "fr", "he", "hi", "it", "ja", "ko", "ms", "nl", "no", "pl", "pt", "ru", "sv", "sw", "tr", "zh"}
WHISPER_LANG = {"ar": "arabic", "da": "danish", "de": "german", "el": "greek", "en": "english", "es": "spanish", "fi": "finnish", "fr": "french",
                "he": "hebrew", "hi": "hindi", "it": "italian", "ja": "japanese", "ko": "korean", "ms": "malay", "nl": "dutch", "no": "norwegian",
                "pl": "polish", "pt": "portuguese", "ru": "russian", "sv": "swedish", "sw": "swahili", "tr": "turkish", "zh": "chinese"}
LORA_SLOTS = 4
os.makedirs(REF_CACHE, exist_ok=True)

S = {}  # server, sr, asr, sv
voices = {}  # chave -> dict(prompt_id, ref_lat, emb, lora)
loras = []  # vozes treinadas registradas (mais recente no fim)
lock = asyncio.Lock()  # preparo de referência / troca de LoRA


@contextlib.asynccontextmanager
async def lifespan(app):
    t0 = time.time()
    from transformers import pipeline
    from speechbrain.inference.speaker import EncoderClassifier
    from nanovllm_voxcpm import VoxCPM
    from nanovllm_voxcpm.models.voxcpm2.config import LoRAConfig
    S["asr"] = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")
    S["sv"] = EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir="/cache/hf/ecapa", run_opts={"device": "cuda"})
    lcfg = None if not NANO_LORA else LoRAConfig(enable_lm=True, enable_dit=True, enable_proj=False, max_loras=LORA_SLOTS, max_lora_rank=32,
                      target_modules_lm=["q_proj", "k_proj", "v_proj", "o_proj"], target_modules_dit=["q_proj", "k_proj", "v_proj", "o_proj"],
                      target_proj_modules=[])
    S["server"] = VoxCPM.from_pretrained(model="openbmb/VoxCPM2", max_num_batched_tokens=8192, max_num_seqs=16, max_model_len=4096,
                                         gpu_memory_utilization=float(os.environ.get("ENGINE_GPU_UTIL", "0.55")), enforce_eager=False, devices=[0], lora_config=lcfg)
    await S["server"].wait_for_ready()
    S["sr"] = int((await S["server"].get_model_info())["sample_rate"])
    print(f"[motor3] pronto em {time.time() - t0:.0f}s (saída {S['sr']} Hz)", flush=True)
    yield
    await S["server"].stop()


app = FastAPI(title="Zayed Voz - motor 3", lifespan=lifespan)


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
    # Trecho final muito curto ("Posso ajudar?") sozinho costuma sair embolado: junta com o anterior.
    if len(out) > 1 and len(out[-1]) < 40 and len(out[-2]) + len(out[-1]) < CHUNK + 60:
        out[-2] = f"{out[-2]} {out.pop()}"
    return out


def _wav(y, sr):
    b = io.BytesIO(); sf.write(b, np.asarray(y, dtype=np.float32), sr, format="WAV", subtype="PCM_16"); return b.getvalue()


def embed(y16):
    with torch.inference_mode():
        e = S["sv"].encode_batch(torch.from_numpy(np.asarray(y16, dtype=np.float32))[None].cuda()).squeeze()
    return torch.nn.functional.normalize(e, dim=-1)


def corta(y, sr, alvo=12.0, maxs=18.0):
    import librosa
    if len(y) <= maxs * sr:
        return y
    iv = librosa.effects.split(y, top_db=35)
    fins = [e for _, e in iv if alvo * sr * 0.6 <= e <= maxs * sr]
    return y[: (min(fins, key=lambda e: abs(e - alvo * sr)) if fins else int(alvo * sr))]


def _prep_files(data: bytes, language: str, clean: bool) -> str:
    """Limpa, corta e transcreve (síncrono; roda numa thread). Devolve a pasta com orig/ref/prompt + meta."""
    import librosa
    key = hashlib.sha256(data).hexdigest()[:24] + ("c" if clean else "r") + language
    d = os.path.join(REF_CACHE, key)
    meta = os.path.join(d, "meta.json")
    if os.path.exists(meta):
        return d
    os.makedirs(d, exist_ok=True)
    y, _ = librosa.load(io.BytesIO(data), sr=16000, mono=True)
    y = y[: 30 * 16000]
    sf.write(os.path.join(d, "orig.wav"), y, 16000)
    if clean:
        try:
            import modal
            limpo = modal.Function.from_name(LIMPEZA_APP, "limpar").remote(_wav(y, 16000))
            y, _ = librosa.load(io.BytesIO(limpo), sr=16000, mono=True)
        except Exception as e:
            print("[motor3] limpeza falhou:", e, flush=True)
    y = y / (np.abs(y).max() + 1e-9) * 0.95
    p = corta(y, 16000)
    txt = S["asr"](p.copy(), generate_kwargs={"language": WHISPER_LANG.get(language, "portuguese"), "task": "transcribe"})["text"].strip()
    sf.write(os.path.join(d, "ref.wav"), y, 16000)
    sf.write(os.path.join(d, "prompt.wav"), p, 16000)
    json.dump({"prompt_text": txt}, open(meta, "w"))
    try:
        import modal
        modal.Volume.from_name("zayed-voz-cache").commit()
    except Exception:
        pass
    return d


async def _registra(ck, prompt_wav, prompt_text, ref_wav, orig_wav, lora=None):
    srv = S["server"]
    v = {"prompt_id": await srv.add_prompt(open(prompt_wav, "rb").read(), "wav", prompt_text),
         "ref_lat": await srv.encode_latents(open(ref_wav, "rb").read(), "wav"),
         "emb": embed(sf.read(orig_wav, dtype="float32")[0]), "lora": lora}
    voices[ck] = v
    if len(voices) > 64:
        velho = voices.pop(next(iter(voices)))
        with contextlib.suppress(Exception):
            await srv.remove_prompt(velho["prompt_id"])
    return v


async def prepare(data, language, clean):
    key = hashlib.sha256(data).hexdigest()[:24] + ("c" if clean else "r") + language
    if key in voices:
        return voices[key]
    async with lock:
        if key in voices:
            return voices[key]
        d = await asyncio.to_thread(_prep_files, data, language, clean)
        info = json.load(open(os.path.join(d, "meta.json")))
        return await _registra(key, os.path.join(d, "prompt.wav"), info["prompt_text"], os.path.join(d, "ref.wav"), os.path.join(d, "orig.wav"))


async def trained(key):
    """Voz treinada no motor 2/3 (LoRA). None se a voz é do motor 1 (Chatterbox)."""
    ck = "treinada:" + key
    if ck in voices:
        return voices[ck]
    d = os.path.join(VOICES_DIR, key)
    if not os.path.exists(os.path.join(d, "voz.json")):
        try:
            import modal
            await asyncio.to_thread(modal.Volume.from_name("zayed-voz-cache").reload)
        except Exception as e:
            print("[motor3] aviso ao recarregar o volume:", e, flush=True)
        if not os.path.exists(os.path.join(d, "voz.json")):
            return None
    info = json.load(open(os.path.join(d, "voz.json"), encoding="utf-8"))
    async with lock:
        lora = None
        if info.get("lora") and os.path.exists(os.path.join(d, "lora_weights.safetensors")):
            if not NANO_LORA:
                return "motor2"
            cfgp = os.path.join(d, "lora_config.json")
            if not os.path.exists(cfgp):  # o Nano-vLLM lê alpha/rank deste arquivo (o treino antigo só gravava voz.json)
                json.dump({"lora_config": info.get("lora_config") or {"r": 32, "alpha": 32}}, open(cfgp, "w"))
            if key not in loras:
                if len(loras) >= LORA_SLOTS:
                    velho = loras.pop(0)
                    with contextlib.suppress(Exception):
                        await S["server"].unregister_lora(velho)
                await S["server"].register_lora(key, d)
                loras.append(key)
            lora = key
        orig = os.path.join(d, "ref.wav")
        return await _registra(ck, os.path.join(d, "prompt.wav"), info["prompt_text"], os.path.join(d, "ref.wav"), orig, lora)


async def uma(v, texto, cfg, seed):
    buf = []
    kw = {"lora_name": v["lora"]} if v.get("lora") else {}
    async for c in S["server"].generate(target_text=texto, prompt_id=v["prompt_id"], ref_audio_latents=v["ref_lat"],
                                        cfg_value=cfg, temperature=S.get("temp", TEMPERATURE), seed=seed, **kw):
        buf.append(c)
    return np.concatenate(buf, axis=0) if buf else np.zeros(1, dtype=np.float32)


def palavras(t):
    import unicodedata
    t = unicodedata.normalize("NFKD", t.lower())
    t = "".join(c for c in t if not unicodedata.combining(c))
    return re.findall(r"[a-z0-9]+", t)


def clareza(texto, ouvido):
    """0..1: quanto o que o Whisper ouviu bate com o texto. Metade da nota é o final (as últimas 4 palavras)."""
    import difflib
    a, b = palavras(texto), palavras(ouvido)
    if not a:
        return 1.0
    geral = difflib.SequenceMatcher(None, a, b, autojunk=False).ratio()
    fim_a, fim_b = a[-4:], b[-6:]
    fim = sum(1 for w in fim_a if w in fim_b) / len(fim_a)
    ultima = 1.0 if a[-1] in b[-2:] else 0.0  # a última palavra tem que ser a última coisa falada
    primeira = 1.0 if b and a[0] in b[:2] else 0.0  # e a primeira, a primeira (sem fala estranha antes)
    return 0.3 * geral + 0.2 * fim + 0.25 * ultima + 0.25 * primeira


ASR_KW = {"generate_kwargs": {"language": "portuguese", "task": "transcribe"}}
asr_lock = asyncio.Lock()  # um Whisper por vez: vários juntos (e com tempo das palavras) estouram a memória da GPU


def ouvir(ws16):
    """Transcreve as versões uma por uma. Devolve os textos."""
    try:
        with torch.inference_mode():
            return [S["asr"](w.copy(), **ASR_KW)["text"].strip() for w in ws16]
    finally:
        torch.cuda.empty_cache()  # devolve a memória do Whisper para a geração da voz


def limites_da_fala(w16, texto):
    """(início da primeira palavra certa, fim da última palavra certa) em segundos, pelo tempo das palavras do Whisper.
    A primeira/última palavra do texto é procurada entre as primeiras/últimas 5 ouvidas. None onde não der."""
    try:
        with torch.inference_mode():
            r = S["asr"](w16.copy(), return_timestamps="word", **ASR_KW)
    except Exception as e:
        print("[motor3] tempo das palavras falhou:", str(e)[:160], flush=True)
        torch.cuda.empty_cache()
        return None, None
    ch = [c for c in (r.get("chunks") or []) if c.get("timestamp") and None not in c["timestamp"]]
    alvo = palavras(texto)
    if not ch or not alvo:
        return None, None
    ini = next((float(c["timestamp"][0]) for c in ch[:5] if alvo[0] in palavras(c["text"])), None)
    fim = next((float(c["timestamp"][1]) for c in reversed(ch[-5:]) if alvo[-1] in palavras(c["text"])), None)
    return ini, fim


def corta_inicio(y, sr, ini_s):
    """Corta a fala estranha antes da primeira palavra certa: começa no trecho de fala que contém essa palavra."""
    import librosa
    if ini_s is None or ini_s < 0.25:
        return y
    iv = librosa.effects.split(y, top_db=38, frame_length=1024, hop_length=256)
    alvo = int(ini_s * sr)
    for s, e in iv:
        if e >= alvo - int(0.08 * sr) and s <= alvo + int(0.25 * sr):
            corte = max(0, s - int(0.12 * sr))  # folga para não comer o começo da primeira sílaba
            if corte > int(0.2 * sr):
                y = y[corte:].copy()
                f = min(len(y), int(0.02 * sr))
                y[:f] *= np.linspace(0.0, 1.0, f, dtype=np.float32)
            return y
    return y


def corta_fim(y, sr, fim_s):
    """Corta o que vem depois da última palavra (murmúrio): termina no fim do trecho de fala que contém essa palavra."""
    import librosa
    if fim_s is None or fim_s <= 0:
        return y
    iv = librosa.effects.split(y, top_db=38, frame_length=1024, hop_length=256)
    alvo = int(fim_s * sr)
    for s, e in iv:
        if s <= alvo + int(0.08 * sr) and e >= alvo - int(0.25 * sr):
            corte = min(len(y), e + int(0.06 * sr))
            if len(y) - corte > int(0.2 * sr):  # só corta se sobrar algo de verdade depois
                y = y[:corte].copy()
                f = min(len(y), int(0.03 * sr))
                y[-f:] *= np.linspace(1.0, 0.0, f, dtype=np.float32)
            return y
    return y


async def melhor(v, texto, cfg, n, notas):
    import librosa
    seeds = [int.from_bytes(os.urandom(3), "little") for _ in range(n)]
    ws = await asyncio.gather(*[uma(v, texto, cfg, s) for s in seeds])
    ws16 = [librosa.resample(w, orig_sr=S["sr"], target_sr=16000) for w in ws]
    sim = [float((embed(w) * v["emb"]).sum()) for w in ws16] if n > 1 else [0.0]
    if not CLAREZA:
        notas.append([round(x, 3) for x in sim])
        return ws[int(np.argmax(sim))]
    try:
        async with asr_lock:
            ouv = await asyncio.to_thread(ouvir, ws16)
            cl = [clareza(texto, t) for t in ouv]
            # Vence a mais clara; entre as quase empatadas (diferença < 0,05), a mais parecida com a voz.
            top = max(cl)
            i = max((k for k in range(n) if cl[k] >= top - 0.05), key=lambda k: sim[k])
            ini, fim = await asyncio.to_thread(limites_da_fala, ws16[i], texto)
            # Corta antes da primeira e depois da última palavra certa; cada corte só fica se o Whisper confirmar
            # que nenhuma palavra do texto sumiu.
            y, nota = ws[i], cl[i]
            cortes = ([lambda a: corta_fim(a, S["sr"], fim)] if CORTA_FIM else []) + [lambda a: corta_inicio(a, S["sr"], ini)]
            for cortar in cortes:
                y2 = cortar(y)
                if len(y2) < len(y):
                    n2 = clareza(texto, (await asyncio.to_thread(ouvir, [librosa.resample(y2, orig_sr=S["sr"], target_sr=16000)]))[0])
                    if n2 >= nota - 0.01:
                        y, nota = y2, max(nota, n2)
    except Exception as e:  # Whisper falhou (ex.: memória): volta ao jeito antigo em vez de não entregar o áudio
        print("[motor3] clareza falhou, usando a semelhança:", str(e)[:160], flush=True)
        torch.cuda.empty_cache()
        notas.append([round(x, 3) for x in sim])
        return ws[int(np.argmax(sim))]
    notas.append({"clareza": [round(x, 2) for x in cl], "voz": [round(x, 3) for x in sim], "ouviu": ouv[i][:200], "cortou": len(y) < len(ws[i])})
    return y


@app.get("/health")
async def health(authorization: str | None = Header(default=None)):
    check(authorization)
    return {"model": "voxcpm2-nanovllm", "device": "cuda", "gpu": torch.cuda.get_device_name(0), "languages": sorted(LANGS),
            "sample_rate": S.get("sr"), "best_of": BEST_OF}


STT_MAX_S = 600  # 10 min por áudio


def _stt(data: bytes, language: str):
    import librosa
    y, _ = librosa.load(io.BytesIO(data), sr=16000, mono=True)
    y = y[: STT_MAX_S * 16000]
    if len(y) < 1600:
        return "", 0.0
    txt = S["asr"](y.copy(), chunk_length_s=30, batch_size=8,
                   generate_kwargs={"language": WHISPER_LANG.get(language, "portuguese"), "task": "transcribe"})["text"].strip()
    return txt, round(len(y) / 16000, 1)


@app.post("/stt")
async def stt(audio: UploadFile = File(...), language: str = Form("pt"), authorization: str | None = Header(default=None)):
    """Transcreve um áudio (ex.: mensagem de voz do WhatsApp). Devolve {text, seconds}."""
    check(authorization)
    data = await audio.read()
    if len(data) < 500:
        raise HTTPException(400, "áudio vazio")
    if language not in LANGS:
        raise HTTPException(400, "idioma não suportado")
    try:
        text, secs = await asyncio.to_thread(_stt, data, language)
    except Exception as e:
        raise HTTPException(400, f"não deu para ler o áudio: {str(e)[:200]}")
    return {"text": text, "seconds": secs}


@app.post("/tts")
async def tts(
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

    v = await trained(voice_model) if voice_model else None
    if voice_model and (v is None or v == "motor2"):  # voz do motor 1 (Chatterbox) ou com LoRA (motor 2): repassa
        destino = MOTOR2_URL if v == "motor2" else OLD_MOTOR_URL
        if not destino:
            raise HTTPException(404, "voz treinada não encontrada")
        import httpx
        async with httpx.AsyncClient(timeout=900) as c:
            r = await c.post(f"{destino}/tts", data={"text": text, "language": language, "exaggeration": exaggeration, "cfg_weight": cfg_weight,
                                                             "temperature": temperature, "voice_model": voice_model},
                             headers={"Authorization": f"Bearer {TOKEN}"} if TOKEN else {})
        if r.status_code != 200:
            raise HTTPException(r.status_code, r.text[:300])
        return Response(r.content, media_type="audio/wav")
    if v is None:
        data = await ref.read() if ref else b""
        if len(data) < 1000:
            raise HTTPException(400, "gravação de referência vazia")
        v = await prepare(data, language, bool(clean))

    cfg = round(1.6 + min(1.0, max(0.0, cfg_weight if cfg_weight is not None else 0.5)) * 0.8, 2)
    n = best_of if best_of is not None else (BEST_OF if len(text) <= BEST_OF_LIMIT else CLAREZA_N if CLAREZA else 1)
    n = max(1, min(8, n))
    notas = []
    partes = await asyncio.gather(*[melhor(v, ch, cfg, n, notas) for ch in split_text(text)])  # trechos em paralelo
    gap = np.zeros(int(S["sr"] * 0.18), dtype=np.float32)
    pieces = []
    for p in partes:
        pieces += [p, gap]
    pieces[-1] = np.zeros(int(S["sr"] * 0.35), dtype=np.float32)  # silêncio no fim: o player não corta a última palavra
    audio = np.concatenate(pieces)
    audio = audio / max(1.0, float(np.abs(audio).max()) / 0.98)
    return Response(_wav(audio, S["sr"]), media_type="audio/wav", headers={"X-Semelhanca": json.dumps(notas)})
