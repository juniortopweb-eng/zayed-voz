"""
Clonagem profissional do Zayed Voz: treina o modelo com 2 a 30 minutos de áudio de uma voz (roda na Modal).

O que o treino faz:
  1. Transcreve o áudio (Whisper) e corta em frases de 4 a 12 segundos.
  2. Treina um LoRA (um "ajuste fino" pequeno, ~40 MB) na parte do modelo que decide ritmo, sotaque e jeito de falar.
  3. Calcula a impressão digital média da voz sobre todo o áudio (timbre mais estável que com 10 s).
  4. Mede a semelhança antes e depois (modelo independente de reconhecimento de locutor) e guarda o resultado.

O resultado fica no volume zayed-voz-cache, em voices/<chave>/, e o motor (modal_app.py) usa quando recebe voice_model=<chave>.

API (mesma senha do motor, segredo zayed-voz-engine):
  POST /train            multipart: key, language, audio (arquivo)  -> {job}
  GET  /train/{job}      -> {status: treinando|pronta|erro, ...}
  DELETE /voices/{key}   apaga a voz treinada

Publicar:  modal deploy modal_train.py
"""
import modal

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1")
    .pip_install("chatterbox-tts==0.1.7", "soundfile>=0.12", "peft>=0.13", "speechbrain>=1.0",
                 "fastapi>=0.115", "python-multipart>=0.0.9", "accelerate>=1.0")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "PYTHONUTF8": "1"})
)
web_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi>=0.115", "python-multipart>=0.0.9")

cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
app = modal.App("zayed-voz-treino")

MAX_MINUTES = 30
TIME_BUDGET = 25 * 60  # segundos de treino, no máximo


@app.function(image=image, gpu="L4", volumes={"/cache": cache}, timeout=3600, max_containers=2)
def treinar(key: str, language: str = "pt") -> dict:
    import json
    import math
    import os
    import random
    import re
    import subprocess
    import time
    from pathlib import Path

    import numpy as np
    import soundfile as sf
    import torch
    import torch.nn.functional as F

    t_start = time.time()
    try:
        cache.reload()  # pega o áudio que acabou de chegar
    except Exception as e:
        print("[treino] aviso ao recarregar o volume:", e, flush=True)
    work = Path(f"/cache/train/{key}")
    out = Path(f"/cache/voices/{key}")
    out.mkdir(parents=True, exist_ok=True)
    status = out / "status.json"

    def save_status(**kw):  # grava num arquivo temporário e troca de uma vez (quem lê nunca vê arquivo pela metade)
        tmp = status.with_suffix(".tmp")
        tmp.write_text(json.dumps(kw))
        os.replace(tmp, status)
        cache.commit()

    save_status(status="treinando", etapa="preparando o áudio")
    try:
        # ---------- 1. áudio único, 24 kHz mono ----------
        srcs = sorted(p for p in work.iterdir() if p.is_file())
        full = Path("/tmp/full.wav")
        lst = Path("/tmp/list.txt")
        parts = []
        for i, s in enumerate(srcs):
            p = Path(f"/tmp/part{i}.wav")
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(s), "-vn", "-ac", "1", "-ar", "24000",
                            "-af", "highpass=f=60,loudnorm=I=-18:TP=-2:LRA=11", str(p)], check=True)
            parts.append(p)
        lst.write_text("".join(f"file '{p}'\n" for p in parts), encoding="utf-8")
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(lst), "-t", str(MAX_MINUTES * 60), str(full)], check=True)
        wav24, sr = sf.read(full, dtype="float32")
        total_min = len(wav24) / sr / 60
        if total_min < 1.5:
            raise ValueError(f"Áudio curto demais ({total_min:.1f} min). Envie pelo menos 2 minutos de fala.")

        import librosa

        wav16 = librosa.resample(wav24, orig_sr=24000, target_sr=16000)

        # ---------- 2. transcrição e frases ----------
        save_status(status="treinando", etapa="transcrevendo")
        from transformers import pipeline

        asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")

        # corta nas pausas: trechos de fala de 4 a 12 s
        iv = librosa.effects.split(wav16, top_db=35, frame_length=1024, hop_length=256)
        segs, cur_s, cur_e = [], None, None
        for a, b in iv:
            a, b = a / 16000, b / 16000
            if cur_s is None:
                cur_s, cur_e = a, b
            elif b - cur_s <= 12 and a - cur_e < 1.2:
                cur_e = b
            else:
                segs.append((cur_s, cur_e))
                cur_s, cur_e = a, b
            while cur_e - cur_s > 14:  # trecho sem pausa muito longo: corta em 10 s
                segs.append((cur_s, cur_s + 10))
                cur_s += 10
        if cur_s is not None:
            segs.append((cur_s, cur_e))
        segs = [(max(0, a - 0.15), min(len(wav16) / 16000, b + 0.15)) for a, b in segs if b - a >= 2.5]
        print(f"[treino] {len(segs)} trechos de fala", flush=True)

        texts = asr([{"raw": wav16[int(a * 16000): int(b * 16000)], "sampling_rate": 16000} for a, b in segs], batch_size=16,
                    generate_kwargs={"language": language, "task": "transcribe"})
        del asr
        torch.cuda.empty_cache()
        utts = [{"s": a, "e": b, "t": t["text"].strip()} for (a, b), t in zip(segs, texts)]
        utts = [u for u in utts if len(re.sub(r"\W", "", u["t"])) >= 8]
        print(f"[treino] {len(utts)} frases com texto", flush=True)
        if len(utts) < 12:
            raise ValueError("Não encontrei fala suficiente no áudio. Envie gravações só com a voz, sem música.")

        # ---------- 3. modelo ----------
        save_status(status="treinando", etapa="preparando o treino", frases=len(utts), minutos=round(total_min, 1))
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS, Conditionals, punc_norm
        from chatterbox.models.t3.modules.cond_enc import T3Cond

        model = ChatterboxMultilingualTTS.from_pretrained("cuda")
        t3, s3, ve, tok = model.t3, model.s3gen, model.ve, model.tokenizer
        hp = t3.hp
        random.seed(0)
        random.shuffle(utts)
        n_val = max(3, len(utts) // 12)
        val, train = utts[:n_val], utts[n_val:]

        def cut16(u):
            return wav16[int(u["s"] * 16000): int(u["e"] * 16000)]

        def cut24(u):
            return wav24[int(u["s"] * 24000): int(u["e"] * 24000)]

        @torch.no_grad()
        def encode(u):
            w = cut16(u)
            st, _ = s3.tokenizer.forward([w])
            st = st[0].long().cpu()
            tt = tok.text_to_tokens(punc_norm(u["t"]), language_id=language)[0].long().cpu()
            tt = torch.cat([torch.tensor([hp.start_text_token]), tt, torch.tensor([hp.stop_text_token])])
            st = torch.cat([torch.tensor([hp.start_speech_token]), st, torch.tensor([hp.stop_speech_token])])
            pr = None
            if u["e"] - u["s"] >= 4:
                p, _ = s3.tokenizer.forward([w[: 6 * 16000]], max_len=hp.speech_cond_prompt_len)
                pr = p[0].long().cpu()
            return {"text": tt, "speech": st, "prompt": pr}

        data = [encode(u) for u in train]
        vdata = [encode(u) for u in val]
        prompts = [d["prompt"] for d in data if d["prompt"] is not None and len(d["prompt"]) >= 100]
        if not prompts:
            raise ValueError("As frases ficaram curtas demais para o treino.")

        # impressão digital média da voz (voice encoder do T3 e x-vector do S3Gen), sobre todas as frases
        with torch.no_grad():
            ve_all = torch.from_numpy(ve.embeds_from_wavs([cut16(u) for u in train], sample_rate=16000))
            spk = ve_all.mean(0, keepdim=True)
            spk = spk / spk.norm(dim=-1, keepdim=True)
            spk = spk.to("cuda")
            sims = F.cosine_similarity(ve_all.cuda(), spk, dim=-1)
        cand = [i for i, u in enumerate(train) if 6 <= u["e"] - u["s"] <= 11]
        best = max(cand or range(len(train)), key=lambda i: float(sims[i]))
        ref_path = out / "ref.wav"
        sf.write(ref_path, cut24(train[best])[: 10 * 24000], 24000)
        with torch.no_grad():
            xv = [s3.speaker_encoder.inference(torch.from_numpy(cut16(u)).float().unsqueeze(0).cuda()) for u in train[:120]]
            xv = torch.cat(xv).mean(0, keepdim=True)
            gen = s3.embed_ref(cut24(train[best])[: 10 * 24000], 24000, device="cuda")
            gen["embedding"] = xv.to(gen["embedding"].dtype)
            best_prompt = data[best]["prompt"] if data[best]["prompt"] is not None else prompts[0]

        # ---------- 4. treino LoRA ----------
        from peft import LoraConfig, get_peft_model, get_peft_model_state_dict

        for p in t3.parameters():
            p.requires_grad_(False)
        lcfg = LoraConfig(r=32, lora_alpha=64, lora_dropout=0.05,
                          target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"])
        pm = get_peft_model(t3.tfmr, lcfg)
        t3.train()
        params = [p for p in t3.parameters() if p.requires_grad]
        opt = torch.optim.AdamW(params, lr=2e-4, weight_decay=0.01)
        accum = 4
        # pouco áudio: mais voltas pelos mesmos dados (a validação para antes de decorar)
        epochs = int(min(40, max(12, -(-160 * accum // max(1, len(data))))))
        total_steps = max(50, epochs * len(data) // accum)
        sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: min(1, (s + 1) / 30) * 0.5 * (1 + math.cos(math.pi * min(s, total_steps) / total_steps)))

        def step_loss(d):
            pr = random.choice(prompts)[: hp.speech_cond_prompt_len].unsqueeze(0).cuda()
            cond = T3Cond(speaker_emb=spk, cond_prompt_speech_tokens=pr, emotion_adv=0.5 * torch.ones(1, 1, 1, device="cuda"))
            tt = d["text"].unsqueeze(0).cuda()
            st = d["speech"].unsqueeze(0).cuda()
            with torch.autocast("cuda", dtype=torch.bfloat16):
                o = t3.forward(t3_cond=cond, text_tokens=tt, text_token_lens=torch.tensor([tt.size(1)], device="cuda"),
                               speech_tokens=st, speech_token_lens=torch.tensor([st.size(1)], device="cuda"), training=True)
            logits = o.speech_logits[:, :-1].float()
            return F.cross_entropy(logits.reshape(-1, logits.size(-1)), st[:, 1:].reshape(-1))

        @torch.no_grad()
        def val_loss():
            t3.eval()
            random.seed(1)
            v = sum(float(step_loss(d)) for d in vdata) / len(vdata)
            t3.train()
            return v

        v0 = val_loss()
        best_v, best_state, step, hist = v0, None, 0, [round(v0, 4)]
        bad = 0
        save_status(status="treinando", etapa="treinando", frases=len(utts), minutos=round(total_min, 1), progresso=0)
        t_train = time.time()
        done = False
        for ep in range(epochs):
            random.shuffle(data)
            for i, d in enumerate(data):
                (step_loss(d) / accum).backward()
                if (i + 1) % accum == 0:
                    torch.nn.utils.clip_grad_norm_(params, 1.0)
                    opt.step()
                    sched.step()
                    opt.zero_grad(set_to_none=True)
                    step += 1
                if time.time() - t_train > TIME_BUDGET:
                    done = True
                    break
            v = val_loss()
            hist.append(round(v, 4))
            if v < best_v - 1e-3:
                best_v, bad = v, 0
                best_state = {k: t.detach().cpu().clone() for k, t in get_peft_model_state_dict(pm).items()}
            else:
                bad += 1
            save_status(status="treinando", etapa="treinando", frases=len(utts), minutos=round(total_min, 1),
                        progresso=round(100 * (ep + 1) / epochs))
            if done or bad >= 2:
                break

        if best_state is None:
            best_state = {k: t.detach().cpu().clone() for k, t in get_peft_model_state_dict(pm).items()}
        from peft import set_peft_model_state_dict

        set_peft_model_state_dict(pm, best_state)
        pm.save_pretrained(str(out))  # adapter_model.safetensors + adapter_config.json
        Conditionals(T3Cond(speaker_emb=spk.cpu(), cond_prompt_speech_tokens=best_prompt.unsqueeze(0),
                            emotion_adv=0.5 * torch.ones(1, 1, 1)), {k: (v.cpu() if torch.is_tensor(v) else v) for k, v in gen.items()}).save(out / "conds.pt")

        # ---------- 5. semelhança antes x depois ----------
        save_status(status="treinando", etapa="medindo o resultado")
        t3.eval()
        from speechbrain.inference.speaker import EncoderClassifier
        import torchaudio

        sv = EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir="/cache/ecapa", run_opts={"device": "cuda"})

        def emb(w, sr_):
            w = torchaudio.functional.resample(torch.as_tensor(w, dtype=torch.float32), sr_, 16000)
            return sv.encode_batch(w.unsqueeze(0).cuda()).squeeze()

        target = torch.stack([emb(cut16(u), 16000) for u in val]).mean(0)
        texts = [u["t"] for u in val[:3]]

        def score(conds, lora_on):
            (pm.base_model.enable_adapter_layers if lora_on else pm.base_model.disable_adapter_layers)()
            model.conds = conds
            sc = []
            for t in texts:
                torch.manual_seed(0)
                w = model.generate(t, language_id=language, temperature=0.6).squeeze().cpu().numpy()
                sc.append(float(F.cosine_similarity(emb(w, model.sr), target, dim=0)))
            return round(sum(sc) / len(sc), 3)

        model.prepare_conditionals(str(ref_path))
        antes = score(model.conds, False)
        depois = score(Conditionals.load(out / "conds.pt").to("cuda"), True)
        info = {"status": "pronta", "frases": len(utts), "minutos": round(total_min, 1), "passos": step,
                "perda_validacao": hist, "semelhanca_antes": antes, "semelhanca_depois": depois,
                "segundos": round(time.time() - t_start)}
        save_status(**info)
        # o áudio original não é mais necessário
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
    import json
    import os
    import re
    import shutil
    from pathlib import Path

    from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile

    TOKEN = os.environ.get("ENGINE_TOKEN", "")
    web = FastAPI(title="Zayed Voz - treino")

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
        d = Path(f"/cache/train/{key}")
        d.mkdir(parents=True, exist_ok=True)
        dest = d / f"{len(list(d.iterdir())):03d}-{re.sub(r'[^A-Za-z0-9._-]', '_', audio.filename or 'audio')}"
        with open(dest, "wb") as f:
            shutil.copyfileobj(audio.file, f, 1024 * 1024)
        v = Path(f"/cache/voices/{key}")
        v.mkdir(parents=True, exist_ok=True)
        (v / "status.json").write_text(json.dumps({"status": "na fila"}))
        cache.commit()
        call = treinar.spawn(key, language)
        return {"job": call.object_id}

    @web.get("/train/{key}")
    def status(key: str, authorization: str | None = Header(default=None)):
        check(authorization)
        try:
            cache.reload()
        except Exception as e:
            print("[api] aviso ao recarregar o volume:", e, flush=True)
        p = Path(f"/cache/voices/{safe(key)}/status.json")
        if not p.exists():
            raise HTTPException(404, "não encontrado")
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except ValueError:  # arquivo sendo gravado agora: tenta de novo na próxima consulta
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
