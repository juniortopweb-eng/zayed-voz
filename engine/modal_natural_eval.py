"""Teste de naturalidade do VoxCPM2: limpeza da referência, cfg, passos. Mede naturalidade (UTMOS) e semelhança (ECAPA).
Uso: modal run modal_natural_eval.py --pasta <dir> --ref carol-ref.wav"""
import modal

app = modal.App("zayed-voz-natural-eval")
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("voxcpm==2.0.3", "soundfile", "librosa", "transformers", "accelerate", "speechbrain>=1.0.3")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "TORCH_HOME": "/cache/torch", "LANG": "C.UTF-8", "PYTHONUTF8": "1"})
)

TEXTO = ("Sabe aquele dia em que tudo parece dar errado? Pois é... hoje foi assim. Acordei atrasada, perdi o ônibus, "
         "e ainda esqueci o celular em casa. Mas, no fim da tarde, recebi uma notícia tão boa que valeu a pena cada minuto.")


def corta(y, sr, alvo=12.0, maxs=18.0):
    import librosa
    if len(y) <= maxs * sr:
        return y
    iv = librosa.effects.split(y, top_db=35)
    fins = [e for _, e in iv if alvo * sr * 0.6 <= e <= maxs * sr]
    return y[: (min(fins, key=lambda e: abs(e - alvo * sr)) if fins else int(alvo * sr))]


@app.function(gpu="L4", volumes={"/cache": cache}, timeout=3600, image=image)
def testar(refs: dict, seeds: int = 2) -> dict:
    import io, numpy as np, soundfile as sf, librosa, torch
    from transformers import pipeline
    from voxcpm import VoxCPM
    from speechbrain.inference.speaker import EncoderClassifier
    asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")
    model = VoxCPM.from_pretrained("openbmb/VoxCPM2", load_denoiser=False)
    SR = model.tts_model.sample_rate
    sv = EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir="/cache/hf/ecapa", run_opts={"device": "cuda"})
    emb = lambda y: torch.nn.functional.normalize(sv.encode_batch(torch.from_numpy(np.asarray(y, dtype=np.float32))[None].cuda()).squeeze(), dim=-1)
    def nota_mos(y16):
        """Variação de ritmo e entonação: desvio do tom (F0) em semitons e quantidade de pausas (fala robótica = tom chapado, sem pausas)."""
        f0, vo, _ = librosa.pyin(np.asarray(y16, dtype=np.float32), fmin=70, fmax=500, sr=16000, frame_length=1024)
        f0 = f0[vo & ~np.isnan(f0)]
        st = float(np.std(12 * np.log2(f0 / np.median(f0)))) if len(f0) > 10 else 0.0
        iv = librosa.effects.split(y16, top_db=35)
        pausas = sum(1 for (a, b), (c, d) in zip(iv[:-1], iv[1:]) if (c - b) / 16000 >= 0.2)
        return round(st, 2), pausas
    out, notas = {}, {}
    prep = {}
    for nome, b in refs.items():
        y, _ = librosa.load(io.BytesIO(b), sr=16000, mono=True); y = y[: 30 * 16000]
        p = corta(y, 16000)
        sf.write(f"/tmp/{nome}-ref.wav", y, 16000); sf.write(f"/tmp/{nome}-p.wav", p, 16000)
        txt = asr(p.copy(), generate_kwargs={"language": "portuguese", "task": "transcribe"})["text"].strip()
        prep[nome] = (f"/tmp/{nome}-p.wav", txt, f"/tmp/{nome}-ref.wav")
        m = nota_mos(y); notas[f"_ref-{nome}"] = {"tom_st": m[0], "pausas": m[1], "seg": round(len(y) / 16000, 1)}
    alvo = emb(librosa.load(io.BytesIO(refs["original"]), sr=16000)[0][: 30 * 16000])
    configs = {
        "original-cfg2-p10": ("original", 2.0, 10), "limpa-cfg2-p10": ("limpa", 2.0, 10),
        "original-cfg1.5-p10": ("original", 1.5, 10), "original-cfg1.5-p20": ("original", 1.5, 20),
        "original-cfg2-p20": ("original", 2.0, 20), "original-cfg1.3-p20": ("original", 1.3, 20),
        "limpa-cfg1.5-p20": ("limpa", 1.5, 20),
    }
    for nome, (r, cfg, ts) in configs.items():
        if r not in prep:
            continue
        p, txt, ref = prep[r]
        ms, ss = [], []
        for s in range(seeds):
            torch.manual_seed(s)
            w = np.asarray(model.generate(text=TEXTO, prompt_wav_path=p, prompt_text=txt, reference_wav_path=ref, cfg_value=cfg,
                                          inference_timesteps=ts, retry_badcase=True), dtype=np.float32)
            w16 = librosa.resample(w, orig_sr=SR, target_sr=16000)
            ms.append(nota_mos(w16)); ss.append(float((emb(w16) * alvo).sum()))
            bio = io.BytesIO(); sf.write(bio, w, SR, format="WAV"); out[f"nat-{nome}-s{s}"] = bio.getvalue()
        notas[nome] = {"tom_st": [m[0] for m in ms], "pausas": [m[1] for m in ms], "semelhanca": round(sum(ss) / len(ss), 3)}
        print(nome, notas[nome], flush=True)
    return {"audios": out, "notas": notas}


@app.local_entrypoint()
def main(pasta: str, ref: str):
    import pathlib, json
    p = pathlib.Path(pasta)
    raw = (p / ref).read_bytes()
    limpa = modal.Function.from_name("zayed-voz-motor2", "limpar").remote(raw)
    (p / "ref-limpa.wav").write_bytes(limpa)
    r = testar.remote({"original": raw, "limpa": limpa})
    for k, v in r["audios"].items():
        (p / f"{k}.wav").write_bytes(v)
    print(json.dumps(r["notas"], ensure_ascii=False, indent=1))
