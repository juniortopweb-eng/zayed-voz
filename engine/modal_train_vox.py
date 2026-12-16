"""
Clonagem profissional do Zayed Voz no motor 2 (VoxCPM2, Apache 2.0): treina um LoRA com 2 a 30 min de áudio de uma voz.

O que o treino faz:
  1. Limpa o áudio (eco e ruído, sem mudar o timbre), corta em frases de 3 a 15 s nas pausas e transcreve (Whisper).
  2. Treina um LoRA (r=32) com o script oficial do VoxCPM, guardando checkpoints pelo caminho.
  3. Testa cada checkpoint (e o modelo sem treino) falando frases que ficaram de fora do treino e mede a semelhança
     com a voz real (ECAPA). Fica o melhor: o treino nunca piora a voz.
  4. Guarda em voices/<chave>/: lora_weights.safetensors, lora_config.json, prompt.wav + texto, ref.wav, status.json.

O motor 2 (modal_vox.py) usa quando recebe voice_model=<chave>.

API (mesma senha do motor, segredo zayed-voz-engine), igual à do treino 1:
  POST /train            multipart: key, language, audio (arquivo)  -> {job}
  GET  /train/{key}      -> {status: na fila|treinando|pronta|erro, ...}
  DELETE /voices/{key}   apaga a voz treinada

Publicar:  modal deploy modal_train_vox.py
"""
import modal

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("voxcpm==2.0.3", "soundfile", "librosa", "transformers", "accelerate", "tensorboardX", "argbind", "pyyaml",
                 "speechbrain>=1.0.3", "fastapi>=0.115", "python-multipart>=0.0.9")
    .run_commands("git clone --depth 1 https://github.com/OpenBMB/VoxCPM /opt/voxcpm")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "PYTHONUTF8": "1"})
)
web_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi>=0.115", "python-multipart>=0.0.9")

cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
app = modal.App("zayed-voz-treino2")

MAX_MINUTES = 30
LORA = {"enable_lm": True, "enable_dit": True, "enable_proj": False, "r": 32, "alpha": 32, "dropout": 0.0}
WHISPER_LANG = {"ar": "arabic", "da": "danish", "de": "german", "el": "greek", "en": "english", "es": "spanish", "fi": "finnish", "fr": "french",
                "he": "hebrew", "hi": "hindi", "it": "italian", "ja": "japanese", "ko": "korean", "ms": "malay", "nl": "dutch", "no": "norwegian",
                "pl": "polish", "pt": "portuguese", "ru": "russian", "sv": "swedish", "sw": "swahili", "tr": "turkish", "zh": "chinese"}


@app.function(image=image, gpu="L4", volumes={"/cache": cache}, timeout=3 * 3600, max_containers=2)
def treinar(key: str, language: str = "pt") -> dict:
    import io, json, os, random, re, shutil, subprocess, time
    from pathlib import Path
    import numpy as np, soundfile as sf, librosa, torch, yaml

    t_start = time.time()
    try:
        cache.reload()
    except Exception as e:
        print("[treino2] aviso ao recarregar o volume:", e, flush=True)
    work = Path(f"/cache/train/{key}")
    out = Path(f"/cache/voices/{key}")
    out.mkdir(parents=True, exist_ok=True)
    status = out / "status.json"

    def save_status(**kw):
        kw["motor"] = "voxcpm2"
        tmp = status.with_suffix(".tmp"); tmp.write_text(json.dumps(kw)); os.replace(tmp, status)
        cache.commit()

    save_status(status="treinando", etapa="preparando o áudio")
    try:
        # ---------- 1. áudio único 16 kHz, limpo ----------
        srcs = sorted(p for p in work.iterdir() if p.is_file())
        parts = []
        for i, s in enumerate(srcs):
            p = f"/tmp/part{i}.wav"
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(s), "-vn", "-ac", "1", "-ar", "16000",
                            "-af", "highpass=f=60,loudnorm=I=-18:TP=-2:LRA=11", p], check=True)
            parts.append(librosa.load(p, sr=16000)[0])
        wav = np.concatenate(parts)[: MAX_MINUTES * 60 * 16000]
        total_min = len(wav) / 16000 / 60
        if total_min < 1.5:
            raise ValueError(f"Áudio curto demais ({total_min:.1f} min). Envie pelo menos 2 minutos de fala.")
        orig = wav.copy()
        save_status(status="treinando", etapa="limpando o áudio", minutos=round(total_min, 1))
        try:
            limpar = modal.Function.from_name("zayed-voz-motor2", "limpar")
            blocos = [wav[i: i + 60 * 16000] for i in range(0, len(wav), 60 * 16000)]
            def wb(y):
                b = io.BytesIO(); sf.write(b, y, 16000, format="WAV", subtype="PCM_16"); return b.getvalue()
            limpos = list(limpar.map([wb(b) for b in blocos]))
            wav = np.concatenate([librosa.load(io.BytesIO(b), sr=16000)[0][: len(o)] for b, o in zip(limpos, blocos)])
        except Exception as e:
            print("[treino2] limpeza falhou, seguindo com o original:", e, flush=True)

        # ---------- 2. frases ----------
        save_status(status="treinando", etapa="transcrevendo", minutos=round(total_min, 1))
        iv = librosa.effects.split(wav, top_db=35, frame_length=1024, hop_length=256)
        segs, cs, ce = [], None, None
        for a, b in iv:
            a, b = a / 16000, b / 16000
            if cs is None:
                cs, ce = a, b
            elif b - cs <= 14 and a - ce < 1.0:
                ce = b
            else:
                segs.append((cs, ce)); cs, ce = a, b
            while ce - cs > 15:
                segs.append((cs, cs + 10)); cs += 10
        if cs is not None:
            segs.append((cs, ce))
        segs = [(max(0, a - 0.1), min(len(wav) / 16000, b + 0.2)) for a, b in segs if b - a >= 3.0]
        from transformers import pipeline
        asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")
        cut = lambda y, u: y[int(u[0] * 16000): int(u[1] * 16000)]
        texts = asr([{"raw": cut(wav, s), "sampling_rate": 16000} for s in segs], batch_size=16,
                    generate_kwargs={"language": WHISPER_LANG.get(language, "portuguese"), "task": "transcribe"})
        del asr; torch.cuda.empty_cache()
        utts = [{"s": a, "e": b, "t": t["text"].strip()} for (a, b), t in zip(segs, texts)]
        utts = [u for u in utts if len(re.sub(r"\W", "", u["t"])) >= 8]
        print(f"[treino2] {len(utts)} frases", flush=True)
        if len(utts) < 12:
            raise ValueError("Não encontrei fala suficiente no áudio. Envie gravações só com a voz, sem música.")

        random.seed(0); random.shuffle(utts)
        n_val = max(3, min(6, len(utts) // 10))
        val, train = utts[:n_val], utts[n_val:]
        dd = Path("/tmp/data"); dd.mkdir(exist_ok=True)
        for i, u in enumerate(utts):
            sf.write(dd / f"{i:04d}.wav", cut(wav, (u["s"], u["e"])), 16000); u["f"] = str(dd / f"{i:04d}.wav")
        # metade das frases leva outra frase da mesma voz como referência (o modelo aprende a usar a referência)
        with open(dd / "train.jsonl", "w", encoding="utf-8") as f:
            for i, u in enumerate(train):
                row = {"audio": u["f"], "text": u["t"], "duration": round(u["e"] - u["s"], 2)}
                if i % 2 == 0:
                    r = random.choice([x for x in train if x is not u])
                    row.update(ref_audio=r["f"], ref_duration=round(r["e"] - r["s"], 2))
                f.write(json.dumps(row, ensure_ascii=False) + "\n")

        # ---------- 3. treino ----------
        from huggingface_hub import snapshot_download
        base = snapshot_download("openbmb/VoxCPM2")
        ck = Path("/tmp/ck")
        eff = 16
        epochs = 8 if len(train) >= 60 else 12  # pouco áudio: mais voltas (o teste de semelhança escolhe o melhor ponto)
        steps = int(min(600, max(120, epochs * len(train) / eff)))
        every = max(40, steps // 4)
        cfg = {"pretrained_path": base, "train_manifest": str(dd / "train.jsonl"), "val_manifest": None, "sample_rate": 16000,
               "out_sample_rate": 48000, "batch_size": 2, "grad_accum_steps": 8, "num_workers": 2, "preprocessing_num_workers": 2,
               "num_iters": steps, "log_interval": 10, "valid_interval": 100000, "save_interval": every, "learning_rate": 1e-4,
               "weight_decay": 0.01, "warmup_steps": min(50, steps // 6), "max_steps": steps, "max_batch_tokens": 8192,
               "max_grad_norm": 1.0, "save_path": str(ck), "tensorboard": "/tmp/tb", "lambdas": {"loss/diff": 1.0, "loss/stop": 1.0}, "lora": LORA}
        Path("/tmp/cfg.yaml").write_text(yaml.safe_dump(cfg))
        save_status(status="treinando", etapa="treinando", frases=len(utts), minutos=round(total_min, 1), progresso=0)
        proc = subprocess.Popen(["python", "scripts/train_voxcpm_finetune.py", "--config_path", "/tmp/cfg.yaml"], cwd="/opt/voxcpm",
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        last = time.time()
        for line in proc.stdout:
            print(line, end="", flush=True)
            m = re.search(r"[Ss]tep[ =:]*(\d+)", line)
            if m and time.time() - last > 30:
                last = time.time()
                save_status(status="treinando", etapa="treinando", frases=len(utts), minutos=round(total_min, 1),
                            progresso=min(99, round(100 * int(m.group(1)) / steps)))
        if proc.wait() != 0:
            raise RuntimeError("o script de treino falhou")
        pontos = sorted(p for p in ck.iterdir() if p.name.startswith("step_") and (p / "lora_weights.safetensors").exists())
        if not pontos:
            raise RuntimeError("o treino não gerou checkpoints")

        # ---------- 4. escolhe o melhor ponto pela semelhança ----------
        save_status(status="treinando", etapa="medindo o resultado", frases=len(utts), minutos=round(total_min, 1))
        from voxcpm import VoxCPM
        from voxcpm.model.voxcpm2 import LoRAConfig
        from speechbrain.inference.speaker import EncoderClassifier
        model = VoxCPM.from_pretrained("openbmb/VoxCPM2", load_denoiser=False, lora_config=LoRAConfig(**LORA))
        sv = EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir="/cache/hf/ecapa", run_opts={"device": "cuda"})
        emb = lambda y: torch.nn.functional.normalize(sv.encode_batch(torch.from_numpy(np.asarray(y, dtype=np.float32))[None].cuda()).squeeze(), dim=-1)
        alvo = torch.nn.functional.normalize(torch.stack([emb(cut(orig, (u["s"], u["e"]))) for u in val]).mean(0), dim=-1)
        # referência de uso: a frase de 6–12 s mais "típica" da voz + ~25 s de fala corrida para o timbre
        embs = {u["f"]: emb(cut(orig, (u["s"], u["e"]))) for u in train[:80]}
        cand = [u for u in train[:80] if 6 <= u["e"] - u["s"] <= 13] or train[:80]
        pu = max(cand, key=lambda u: float((embs[u["f"]] * alvo).sum()))
        shutil.copy(pu["f"], out / "prompt.wav")
        ref = []; tot = 0
        for u in sorted(train[:80], key=lambda u: -float((embs[u["f"]] * alvo).sum())):
            if tot >= 25:
                break
            y = cut(wav, (u["s"], u["e"])); ref += [y, np.zeros(4800, dtype=np.float32)]; tot += len(y) / 16000
        sf.write(out / "ref.wav", np.concatenate(ref), 16000)
        frases_teste = [u["t"] for u in val[:3]]

        def nota():
            sc = []
            for t in frases_teste:
                torch.manual_seed(0)
                w = model.generate(text=t, prompt_wav_path=str(out / "prompt.wav"), prompt_text=pu["t"],
                                   reference_wav_path=str(out / "ref.wav"), cfg_value=2.0, inference_timesteps=10, retry_badcase=True)
                sc.append(float((emb(librosa.resample(np.asarray(w, dtype=np.float32), orig_sr=model.tts_model.sample_rate, target_sr=16000)) * alvo).sum()))
            return round(sum(sc) / len(sc), 3)

        model.set_lora_enabled(False)
        antes = nota()
        model.set_lora_enabled(True)
        notas = {}
        for p in pontos:
            model.unload_lora(); model.load_lora(str(p))
            notas[p.name] = nota()
            print("[treino2]", p.name, notas[p.name], flush=True)
        melhor = max(notas, key=notas.get)
        usa_lora = notas[melhor] > antes
        if usa_lora:
            shutil.copy(ck / melhor / "lora_weights.safetensors", out / "lora_weights.safetensors")
        (out / "lora_config.json").write_text(json.dumps({"lora_config": LORA}))  # lido pelo motor 3 (Nano-vLLM)
        (out / "voz.json").write_text(json.dumps({"prompt_text": pu["t"], "lora": usa_lora, "lora_config": LORA}, ensure_ascii=False))
        info = {"status": "pronta", "frases": len(utts), "minutos": round(total_min, 1), "passos": steps, "checkpoints": notas,
                "semelhanca_antes": antes, "semelhanca_depois": max(antes, notas[melhor]), "segundos": round(time.time() - t_start)}
        save_status(**info)
        for p in srcs:
            p.unlink(missing_ok=True)
        cache.commit()
        return info
    except Exception as e:
        import traceback
        traceback.print_exc()
        msg = str(e) if isinstance(e, ValueError) else "Falha no treino. Tente de novo ou envie outro áudio."
        save_status(status="erro", erro=msg)
        return {"status": "erro", "erro": msg}


@app.function(image=web_image, volumes={"/cache": cache}, secrets=[modal.Secret.from_name("zayed-voz-engine")], timeout=600)
@modal.asgi_app()
def api():
    import json, os, re, shutil
    from pathlib import Path
    from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile

    TOKEN = os.environ.get("ENGINE_TOKEN", "")
    web = FastAPI(title="Zayed Voz - treino 2")

    def check(auth):
        if TOKEN and auth != f"Bearer {TOKEN}":
            raise HTTPException(401, "senha errada")

    def safe(key):
        if not re.fullmatch(r"[a-z0-9-]{6,64}", key):
            raise HTTPException(400, "chave inválida")
        return key

    @web.post("/train")
    async def train(key: str = Form(...), language: str = Form("pt"), audio: UploadFile = File(...), authorization: str | None = Header(default=None)):
        check(authorization)
        key = safe(key)
        d = Path(f"/cache/train/{key}"); d.mkdir(parents=True, exist_ok=True)
        dest = d / f"{len(list(d.iterdir())):03d}-{re.sub(r'[^A-Za-z0-9._-]', '_', audio.filename or 'audio')}"
        with open(dest, "wb") as f:
            shutil.copyfileobj(audio.file, f, 1024 * 1024)
        v = Path(f"/cache/voices/{key}"); v.mkdir(parents=True, exist_ok=True)
        (v / "status.json").write_text(json.dumps({"status": "na fila", "motor": "voxcpm2"}))
        cache.commit()
        call = treinar.spawn(key, language)
        return {"job": call.object_id}

    @web.get("/train/{key}")
    def status(key: str, authorization: str | None = Header(default=None)):
        check(authorization)
        try:
            cache.reload()
        except Exception as e:
            print("[api2] aviso ao recarregar o volume:", e, flush=True)
        p = Path(f"/cache/voices/{safe(key)}/status.json")
        if not p.exists():
            raise HTTPException(404, "não encontrado")
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except ValueError:
            return {"status": "treinando", "etapa": "treinando"}

    @web.delete("/voices/{key}")
    def delete(key: str, authorization: str | None = Header(default=None)):
        check(authorization)
        key = safe(key)
        shutil.rmtree(f"/cache/voices/{key}", ignore_errors=True)
        shutil.rmtree(f"/cache/train/{key}", ignore_errors=True)
        cache.commit()
        return {"ok": True}

    return web
