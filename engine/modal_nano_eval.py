"""Teste do motor acelerado (nano-vllm-voxcpm, MIT) contra o VoxCPM2 normal: tempo e semelhança da voz.
Uso: modal run modal_nano_eval.py --pasta <dir> --ref ibra.wav"""
import modal

app = modal.App("zayed-voz-nano-eval")
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
ENV = {"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "PYTHONUTF8": "1"}

nano_image = (
    modal.Image.from_registry("nvidia/cuda:12.6.3-devel-ubuntu22.04", add_python="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("torch==2.7.1", "torchaudio==2.7.1", index_url="https://download.pytorch.org/whl/cu126")
    .pip_install("packaging", "ninja", "psutil", "wheel", "setuptools")
    .run_commands("pip install flash-attn==2.8.3 --no-build-isolation")
    .pip_install("nano-vllm-voxcpm==2.0.5", "soundfile", "librosa", "transformers>=4.51", "speechbrain>=1.0.3")
    .env(ENV)
)
base_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("voxcpm==2.0.3", "soundfile", "librosa", "transformers", "accelerate", "speechbrain>=1.0.3")
    .env(ENV)
)

TEXTOS = [
    "Oi, tudo bem? Hoje eu quero te mostrar uma novidade que vai mudar a forma como você trabalha. É simples, rápido e funciona de verdade.",
    "Existe um recurso que está presente na vida de todo designer: o Lorem Ipsum. Sim, ele mesmo! Aquela ótima solução para preencher espaços de texto.",
    "Fica comigo até o final, porque no fim eu vou te contar o segredo que ninguém fala sobre esse assunto.",
]


def _prep(ref: bytes):
    import io, librosa, soundfile as sf
    y, _ = librosa.load(io.BytesIO(ref), sr=16000, mono=True); y = y[: 30 * 16000]
    iv = librosa.effects.split(y, top_db=35)
    fins = [e for _, e in iv if 7.2 * 16000 <= e <= 18 * 16000]
    p = y[: (min(fins, key=lambda e: abs(e - 12 * 16000)) if fins else 12 * 16000)]
    def wb(a):
        b = io.BytesIO(); sf.write(b, a, 16000, format="WAV", subtype="PCM_16"); return b.getvalue()
    return y, p, wb(y), wb(p)


def _transcrever(p):
    import torch
    from transformers import pipeline
    asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")
    t = asr(p.copy(), generate_kwargs={"language": "portuguese", "task": "transcribe"})["text"].strip()
    del asr; torch.cuda.empty_cache()
    return t


def _ecapa():
    import torch, numpy as np
    from speechbrain.inference.speaker import EncoderClassifier
    sv = EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir="/cache/hf/ecapa", run_opts={"device": "cuda"})
    return lambda y: torch.nn.functional.normalize(sv.encode_batch(torch.from_numpy(np.asarray(y, dtype=np.float32))[None].cuda()).squeeze(), dim=-1)


@app.function(gpu="L4", volumes={"/cache": cache}, timeout=3600, image=nano_image)
async def nano(ref: bytes, temps: list = [1.0], so_ref: bool = False) -> dict:
    import io, time, numpy as np, soundfile as sf, librosa
    from nanovllm_voxcpm import VoxCPM
    y, p, ref_wav, p_wav = _prep(ref)
    txt = _transcrever(p)
    emb = _ecapa(); alvo = emb(y)
    t0 = time.time()
    server = VoxCPM.from_pretrained(model="openbmb/VoxCPM2", max_num_batched_tokens=8192, max_num_seqs=8, max_model_len=4096,
                                    gpu_memory_utilization=0.7, enforce_eager=False, devices=[0])
    await server.wait_for_ready()
    carga = time.time() - t0
    sr = int((await server.get_model_info())["sample_rate"])
    pid = await server.add_prompt(p_wav, "wav", txt)
    ref_lat = await server.encode_latents(ref_wav, "wav")
    out, res = {}, []

    async def um(texto, seed, temp=1.0):
        buf = []
        async for c in server.generate(target_text=texto, prompt_id=pid, ref_audio_latents=ref_lat, cfg_value=2.0, temperature=temp, seed=seed):
            buf.append(c)
        return np.concatenate(buf, axis=0)

    await um("Aquecendo o motor.", 99)  # 1ª chamada compila
    for temp in temps:
      for i, t in enumerate(TEXTOS):
        for s in range(3):
            t1 = time.time(); w = await um(t, s, temp); dt = time.time() - t1
            sim = float((emb(librosa.resample(w, orig_sr=sr, target_sr=16000)) * alvo).sum())
            res.append({"temp": temp, "texto": i, "seed": s, "seg_audio": round(len(w) / sr, 1), "seg_geracao": round(dt, 2), "rtf": round(dt / (len(w) / sr), 3), "sem": round(sim, 3)})
            b = io.BytesIO(); sf.write(b, w, sr, format="WAV"); out[f"nano-temp{temp}-t{i}-s{s}"] = b.getvalue()
    # 3 versões ao mesmo tempo (o "melhor de 3" em paralelo)
    import asyncio
    t1 = time.time(); ws = await asyncio.gather(*[um(TEXTOS[0], 10 + s) for s in range(3)]); par = time.time() - t1
    await server.stop()
    return {"audios": out, "res": res, "carga_s": round(carga, 1), "melhor_de_3_paralelo_s": round(par, 2), "seg_audio": round(len(ws[0]) / sr, 1), "texto_prompt": txt}


@app.function(gpu="L4", volumes={"/cache": cache}, timeout=3600, image=base_image)
def normal(ref: bytes) -> dict:
    import io, time, numpy as np, soundfile as sf, librosa, torch
    from voxcpm import VoxCPM
    y, p, ref_wav, p_wav = _prep(ref)
    txt = _transcrever(p)
    emb = _ecapa(); alvo = emb(y)
    sf.write("/tmp/p.wav", p, 16000); sf.write("/tmp/r.wav", y, 16000)
    model = VoxCPM.from_pretrained("openbmb/VoxCPM2", load_denoiser=False)
    sr = model.tts_model.sample_rate
    model.generate(text="Aquecendo o motor.", prompt_wav_path="/tmp/p.wav", prompt_text=txt, reference_wav_path="/tmp/r.wav")
    out, res = {}, []
    for i, t in enumerate(TEXTOS):
        for s in range(3):
            torch.manual_seed(s)
            t1 = time.time()
            w = np.asarray(model.generate(text=t, prompt_wav_path="/tmp/p.wav", prompt_text=txt, reference_wav_path="/tmp/r.wav", cfg_value=2.0,
                                          inference_timesteps=10, retry_badcase=True), dtype=np.float32)
            dt = time.time() - t1
            sim = float((emb(librosa.resample(w, orig_sr=sr, target_sr=16000)) * alvo).sum())
            res.append({"texto": i, "seed": s, "seg_audio": round(len(w) / sr, 1), "seg_geracao": round(dt, 2), "rtf": round(dt / (len(w) / sr), 3), "sem": round(sim, 3)})
            b = io.BytesIO(); sf.write(b, w, sr, format="WAV"); out[f"normal-t{i}-s{s}"] = b.getvalue()
    return {"audios": out, "res": res}


@app.local_entrypoint()
def temperaturas(pasta: str, ref: str):
    import pathlib, statistics as st
    p = pathlib.Path(pasta)
    r = nano.remote((p / ref).read_bytes(), [0.6, 0.75, 0.9])
    for k, v in r.pop("audios").items():
        (p / f"{k}.wav").write_bytes(v)
    res = r.pop("res")
    for temp in (0.6, 0.75, 0.9):
        xs = [x for x in res if x["temp"] == temp]
        melhor = [max(x["sem"] for x in xs if x["texto"] == i) for i in range(3)]
        print(f"temp {temp}: semelhança média {st.mean(x['sem'] for x in xs):.3f} | melhor de 3 {st.mean(melhor):.3f} | RTF {st.mean(x['rtf'] for x in xs):.3f}")


@app.local_entrypoint()
def main(pasta: str, ref: str):
    import pathlib, json, statistics as st
    p = pathlib.Path(pasta)
    b = (p / ref).read_bytes()
    jn, jb = nano.spawn(b), normal.spawn(b)
    for nome, j in (("normal", jb), ("nano", jn)):
        try:
            r = j.get()
        except Exception as e:
            print(nome, "FALHOU:", repr(e)[:600]); continue
        for k, v in r.pop("audios").items():
            (p / f"{k}.wav").write_bytes(v)
        res = r.pop("res")
        print(f"== {nome}: RTF médio {st.mean(x['rtf'] for x in res):.3f} | semelhança média {st.mean(x['sem'] for x in res):.3f}")
        print(json.dumps(r, ensure_ascii=False))
        for x in res:
            print("  ", x)
