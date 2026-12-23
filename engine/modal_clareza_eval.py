"""Teste de clareza do motor 3: o jeito antigo (melhor de N pela semelhança) contra o novo (Whisper escolhe a mais clara
e corta o murmúrio do fim). Gera os áudios e confere o final de cada um.
Uso: modal run modal_clareza_eval.py --ref ../../teste-vozes/referencia.wav --saida ../../teste-vozes/clareza"""
import modal

cache = modal.Volume.from_name("zayed-voz-cache", create_if_missing=True)
app = modal.App("zayed-voz-clareza-eval")
image = (
    modal.Image.from_registry("nvidia/cuda:12.6.3-devel-ubuntu22.04", add_python="3.11")
    .apt_install("ffmpeg", "libsndfile1", "git")
    .pip_install("torch==2.7.1", "torchaudio==2.7.1", index_url="https://download.pytorch.org/whl/cu126")
    .pip_install("packaging", "ninja", "psutil", "wheel", "setuptools")
    .run_commands("pip install flash-attn==2.8.3 --no-build-isolation")
    .pip_install("nano-vllm-voxcpm==2.0.5", "soundfile", "librosa", "transformers>=4.51", "speechbrain>=1.0.3",
                 "fastapi>=0.115", "python-multipart>=0.0.9", "httpx")
    .env({"HF_XET_CACHE": "/tmp/hf-xet", "HF_HOME": "/cache/hf", "LANG": "C.UTF-8", "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True", "PYTHONUTF8": "1", "REF_CACHE": "/tmp/refs"})
    .add_local_file("server_nano.py", "/root/server_nano.py")
)
MODOS = ("antigo", "novo")
TEXTOS = [
    "Consegui os valores! Temos sim: Renex 95, 35 reais o quilo. Isotiazolinona, 16 reais o quilo. Quantos quilos você precisa de cada?",
    "Boa noite! Tô aqui sim, é o Zayed. Seu pedido já está com a equipe, que vai finalizar com você amanhã cedo. Posso ajudar em mais alguma coisa?",
    "No Renex 95 o valor é o mesmo comprando mais, fica 35 reais o quilo. Quer manter os 100 quilos ou prefere ajustar a quantidade?",
    "Oi, Luminax! Tudo bem? Temos o galão de 10 litros por 89 reais e 90 centavos. Vou verificar e já te retórno.",
    "Olá! Bom dia. O frete para Salvador sai por 25 reais e chega em dois dias úteis.",
    "Perfeito! Anotei aqui. Assim que a equipe confirmar a entrega, eu te aviso por aqui. Obrigado pela preferência!",
]


@app.function(image=image, gpu="L4", volumes={"/cache": cache}, timeout=3600)
def avaliar(ref: bytes, rodadas: int = 3) -> dict:
    import io, sys, soundfile as sf, librosa
    sys.path.insert(0, "/root")
    import server_nano as sn
    from fastapi.testclient import TestClient
    out = {"res": [], "wavs": {}}
    with TestClient(sn.app) as c:
        for modo in MODOS:
            sn.CLAREZA = modo != "antigo"
            sn.S["temp"] = 0.7 if modo == "novo-t07" else sn.TEMPERATURE
            for i, t in enumerate(TEXTOS):
                for r in range(rodadas):
                    resp = c.post("/tts", data={"text": t, "language": "pt", "clean": "0"}, files={"ref": ("ref.wav", ref, "audio/wav")})
                    assert resp.status_code == 200, resp.text[:300]
                    y, sr = sf.read(io.BytesIO(resp.content), dtype="float32")
                    y16 = librosa.resample(y, orig_sr=sr, target_sr=16000)
                    ouviu = sn.S["asr"](y16.copy(), generate_kwargs={"language": "portuguese", "task": "transcribe"})["text"].strip()
                    nota = sn.clareza(t, ouviu)
                    out["res"].append({"modo": modo, "texto": i + 1, "rodada": r + 1, "nota": round(nota, 2), "ouviu": ouviu, "seg": round(len(y) / sr, 1)})
                    out["wavs"][f"{modo}-{i + 1}-{r + 1}.wav"] = resp.content
                    print(modo, i + 1, r + 1, round(nota, 2), "|", ouviu[:35], "…", ouviu[-45:], flush=True)
    return out


@app.local_entrypoint()
def main(ref: str, saida: str, rodadas: int = 3):
    import os, json
    os.makedirs(saida, exist_ok=True)
    r = avaliar.remote(open(ref, "rb").read(), rodadas)
    for k, v in r["wavs"].items():
        open(os.path.join(saida, k), "wb").write(v)
    json.dump(r["res"], open(os.path.join(saida, "notas.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    for modo in MODOS:
        ns = [x["nota"] for x in r["res"] if x["modo"] == modo]
        ruins = sum(1 for x in ns if x < 0.85)
        print(f"{modo}: nota média {sum(ns) / len(ns):.2f}, finais ruins {ruins} de {len(ns)}")
