"""
Avaliação de semelhança de voz do Zayed Voz (roda na Modal, não fica publicado).

Gera o mesmo texto com várias versões do modelo e ajustes, e mede quanto cada resultado se parece com a
gravação original usando um modelo independente de reconhecimento de locutor (ECAPA, SpeechBrain).
Semelhança: 1,0 = mesma voz; acima de ~0,6 já costuma ser reconhecido como a mesma pessoa.

  modal run modal_eval.py --refs caminho1.wav,caminho2.wav --out pasta-de-saida
"""
import modal

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1")
    .pip_install("chatterbox-tts==0.1.7", "soundfile>=0.12", "speechbrain>=1.0")
    .env({"HF_HOME": "/cache/hf"})
)
cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
app = modal.App("zayed-voz-avaliacao")

TEXT = "Bom dia! Hoje eu quero falar com você sobre um assunto muito importante, que pode mudar a forma como você trabalha."

WEIGHTS = {
    "v2": ("t3_mtl23ls_v2.safetensors", "s3gen.pt"),
    "v3": ("t3_mtl23ls_v3.safetensors", "s3gen_v3.pt"),
    "t3v3+s3v2": ("t3_mtl23ls_v3.safetensors", "s3gen.pt"),
    "t3v2+s3v3": ("t3_mtl23ls_v2.safetensors", "s3gen_v3.pt"),
}
SETTINGS = [  # (nome, exaggeration, cfg_weight, temperature)
    ("padrão", 0.5, 0.5, 0.8),
    ("temp 0.6", 0.5, 0.5, 0.6),
]


@app.function(image=image, gpu="L4", volumes={"/cache": cache}, timeout=3600)
def avaliar(refs: list[bytes]) -> tuple[list[dict], dict[str, bytes]]:
    import io
    import os
    import tempfile
    import time
    from pathlib import Path

    import soundfile as sf
    import torch
    import torchaudio
    from huggingface_hub import snapshot_download
    from speechbrain.inference.speaker import EncoderClassifier

    from chatterbox.mtl_tts import ChatterboxMultilingualTTS
    from chatterbox.models.s3gen import S3Gen

    # Os pesos v3 não trazem dois valores que o próprio modelo calcula ao iniciar (filtros de áudio).
    _orig = S3Gen.load_state_dict
    S3Gen.load_state_dict = lambda self, sd, strict=True, **kw: _orig(self, sd, strict=False, **kw)

    snap = Path(snapshot_download("ResembleAI/chatterbox", allow_patterns=["ve.pt", "t3_mtl23ls_v*.safetensors", "s3gen*.pt", "grapheme_mtl_merged_expanded_v1.json", "mtl_tokenizer.json", "conds.pt", "Cangjie5_TC.json"]))
    cache.commit()
    sv = EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir="/cache/ecapa", run_opts={"device": "cuda"})

    def emb(wav, sr):
        w = torch.as_tensor(wav, dtype=torch.float32)
        if w.dim() > 1:
            w = w.mean(-1)
        w = torchaudio.functional.resample(w, sr, 16000)
        return sv.encode_batch(w.unsqueeze(0).cuda()).squeeze()

    tmp = Path(tempfile.mkdtemp())
    ref_paths, ref_embs = [], []
    for i, b in enumerate(refs):
        p = tmp / f"ref{i}.wav"
        p.write_bytes(b)
        w, sr = sf.read(p)
        ref_paths.append(str(p))
        ref_embs.append(emb(w, sr))

    rows, audios = [], {}
    for wname, (t3f, s3f) in WEIGHTS.items():
        d = tmp / wname
        d.mkdir()
        for f in ["ve.pt", "grapheme_mtl_merged_expanded_v1.json", "conds.pt", "Cangjie5_TC.json", "mtl_tokenizer.json"]:
            if (snap / f).exists():
                os.symlink(snap / f, d / f)
        os.symlink(snap / t3f, d / "t3_mtl23ls_v2.safetensors")
        os.symlink(snap / s3f, d / "s3gen.pt")
        try:
            model = ChatterboxMultilingualTTS.from_local(d, "cuda")
        except Exception as e:  # versão incompatível com esta biblioteca
            rows.append({"pesos": wname, "ajuste": "-", "erro": str(e)[:200]})
            continue
        for sname, ex, cfg, temp in SETTINGS:
            for ri, rp in enumerate(ref_paths):
                sims, secs = [], []
                for seed in (1, 2):
                    torch.manual_seed(seed)
                    t = time.time()
                    wav = model.generate(TEXT, language_id="pt", audio_prompt_path=rp, exaggeration=ex, cfg_weight=cfg, temperature=temp)
                    secs.append(time.time() - t)
                    w = wav.squeeze().cpu().numpy()
                    sims.append(float(torch.nn.functional.cosine_similarity(emb(w, model.sr), ref_embs[ri], dim=0)))
                    if seed == 1:
                        buf = io.BytesIO()
                        sf.write(buf, w, model.sr, format="WAV")
                        audios[f"ref{ri}_{wname}_{sname}.wav"] = buf.getvalue()
                rows.append({"pesos": wname, "ajuste": sname, "ref": ri, "semelhanca": round(sum(sims) / len(sims), 3),
                             "segundos_geracao": round(sum(secs) / len(secs), 1), "duracao_audio": round(len(w) / model.sr, 1)})
        del model
        torch.cuda.empty_cache()
    return rows, audios


@app.local_entrypoint()
def main(refs: str, out: str):
    from pathlib import Path

    rows, audios = avaliar.remote([Path(p).read_bytes() for p in refs.split(",")])
    o = Path(out)
    o.mkdir(parents=True, exist_ok=True)
    for name, b in audios.items():
        (o / name).write_bytes(b)
    for r in rows:
        print(r)
