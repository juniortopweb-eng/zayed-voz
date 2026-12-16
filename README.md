# Zayed Voz

Plataforma própria de **clonagem de voz e texto para fala**, com cobrança em tokens.
Não depende de nenhum serviço pago por uso: o motor de voz é um modelo aberto que roda no seu servidor.

## Como funciona

```
Cliente (navegador) ──> Painel Zayed Voz (Node, pasta server/ e public/) ──> Motor de voz (Python + GPU, pasta engine/)
                         contas, tokens, Pix, histórico                       modelo Chatterbox Multilingual
```

- **Motor de voz**: [Chatterbox Multilingual](https://github.com/resemble-ai/chatterbox), da Resemble AI, **licença MIT**
  (uso comercial permitido). Clona uma voz com 10 s de áudio, sem treino ("zero-shot"), em 23 idiomas, incluindo português.
- **Clonar** = guardar a gravação de referência (limpa, normalizada, até 30 s). Ela acompanha cada pedido de fala.
- **Tokens**: 1 token = 1 caractere gerado. Clonar custa 500 tokens (ajustável). O dono da plataforma é ilimitado.
- **Vendas**: planos de 30 dias (tokens + vagas de voz) e pacotes avulsos, por Pix no Mercado Pago, com liberação automática.

## Funções

| Cliente | Administração |
|---|---|
| Texto para fala com expressividade, ritmo, variação, velocidade, tom, idioma e formato (MP3/WAV/FLAC) | Faturamento, vendas, lucro estimado, uso do motor |
| Clonar voz: gravar no navegador ou enviar arquivo, limpeza de ruído, termo de consentimento | Clientes: somar/tirar tokens, dar plano, bloquear |
| Minhas vozes, biblioteca de vozes prontas (com favoritas) | Planos e pacotes: preços e tokens |
| Histórico com busca, ouvir, baixar, reusar texto | Ajustes: motor, Mercado Pago, presente de cadastro, preço da clonagem |
| Planos e créditos com Pix, extrato e pagamentos | Vozes da biblioteca para todos os clientes |

## Rodar no computador (teste, sem GPU)

```bash
npm install
node --env-file=.env.test server/index.js   # ZV_FAKE=1: motor e Pix simulados
```

Abra http://localhost:3100. A primeira conta criada é a do dono (ou defina `OWNER_EMAIL` no `.env`).

## Colocar no ar

### 1. Painel (o mesmo servidor do Zayed AI serve)

```bash
cp .env.example .env     # preencha OWNER_EMAIL, PUBLIC_URL, MP_ACCESS_TOKEN, TRUST_PROXY=1
npm install --omit=dev
pm2 start server/index.js --name zayed-voz
```

Precisa de Node 22.13+ e **ffmpeg** instalado. Nginx com HTTPS na frente (`client_max_body_size 25m;` para os uploads e `proxy_read_timeout 720s;` para as gerações longas não serem cortadas).
Faça backup da pasta `data/` (banco, gravações de referência e áudios).

### 2. Motor de voz (máquina com GPU NVIDIA, 8 GB de VRAM ou mais)

Com Docker:

```bash
cd engine
docker build -t zayed-voz-motor .
docker run -d --gpus all --restart unless-stopped -p 8800:8800 \
  -e ENGINE_TOKEN=uma-senha-longa -v hf-cache:/root/.cache/huggingface zayed-voz-motor
```

Sem Docker (Python 3.11):

```bash
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu124
pip install -r requirements.txt
ENGINE_TOKEN=uma-senha-longa uvicorn server:app --host 0.0.0.0 --port 8800
```

Na primeira vez ele baixa o modelo (alguns GB). Depois, em **Administração › Ajustes**, preencha o endereço
(`http://IP-DA-GPU:8800`) e a mesma senha. A tela mostra se o motor respondeu e qual GPU ele usa.

### 3. Motor de criação de voz com IA (opcional, mesma máquina com GPU)

Cria vozes novas a partir de uma descrição (gênero, tom, emoção, ritmo, qualidade). Usa o
[Parler-TTS Multilingual](https://huggingface.co/parler-tts/parler-tts-mini-multilingual-v1.1) (Apache 2.0).
A amostra gerada vira a gravação de referência, e o motor principal fala qualquer texto com ela.
Roda separado porque usa outra versão da biblioteca transformers.

```bash
cd engine
docker build -f Dockerfile.design -t zayed-voz-design .
docker run -d --gpus all --restart unless-stopped -p 8801:8801 \
  -e ENGINE_TOKEN=uma-senha-longa -v hf-cache:/root/.cache/huggingface zayed-voz-design
```

Em **Administração › Ajustes**, preencha "Endereço do motor de criação de voz" (`http://IP-DA-GPU:8801`).
Cada pedido cobra `design_cost` tokens (padrão 200) e cria até 3 opções; salvar uma delas cobra o preço da clonagem.

### Opção recomendada: Modal (GPU serverless, paga só quando usa)

Os dois motores já vêm prontos para a [Modal](https://modal.com): cobram por segundo, desligam sozinhos
depois de 5 minutos parados e usam no máximo 1 GPU L4 cada.

```bash
pip install modal && modal setup          # uma vez, conecta à sua conta
cd engine
modal secret create zayed-voz-engine ENGINE_TOKEN=uma-senha-longa
modal deploy modal_nano.py                # motor 3: o mesmo VoxCPM2 ~5x mais rápido (Nano-vLLM) — o recomendado
modal deploy modal_vox.py                 # motor 2 (VoxCPM2): limpeza da gravação e vozes treinadas (LoRA)
modal deploy modal_train_vox.py           # clonagem profissional do motor 2 (treino por voz)
modal deploy modal_design.py              # motor de criação de voz
modal deploy modal_app.py                 # motor 1 (Chatterbox): só para vozes treinadas nele
modal deploy modal_train.py               # treino do motor 1 (antigo)
```

**Motor 2 (VoxCPM2, Apache 2.0):** mais fiel à voz original que o motor 1. Antes de clonar, limpa a gravação
(eco com WPE + ruído com DeepFilterNet, sem mudar o timbre), transcreve os primeiros ~12 s e usa a gravação
inteira (até 30 s) como referência. Em textos de até 300 caracteres gera 3 versões de cada trecho e entrega a mais
parecida com a voz (semelhança medida com ECAPA). Na voz de teste: 0,81 (motor 1) → ~0,87. Uma fala de 10 s sai
em ~30 s com a máquina ligada. Pedidos com `voice_model` de vozes treinadas no motor 1 são repassados para ele.
Em Ajustes, use o endereço do `modal_vox.py` como "Endereço do motor" e o do `modal_train_vox.py` como
"Endereço do serviço de clonagem profissional".

**Motor 3 (VoxCPM2 no Nano-vLLM, MIT):** o mesmo modelo e a mesma preparação da gravação do motor 2 (usa a
limpeza publicada no `modal_vox.py`), mas gera todos os trechos ao mesmo tempo e o "melhor de 5" em paralelo.
Medido na L4: máquina parada → ligada em ~65 s; 1º áudio com uma gravação nova ~34 s (limpeza + transcrição);
depois, uma fala de 9 s com melhor de 5 em ~5 s e um texto de 670 caracteres (42 s de áudio) em ~9 s.
Custo de GPU ~R$ 0,04–0,05 por minuto de áudio. Vozes treinadas com LoRA são repassadas ao motor 2 (o kernel de
LoRA do Nano-vLLM 2.0.5 não compilou na L4; `NANO_LORA=1` liga quando funcionar) e as do motor 1 ao motor 1.
Em Ajustes, use o endereço do `modal_nano.py` como "Endereço do motor".

**Clonagem profissional:** o cliente envia de 5 a 30 minutos de áudio de uma voz já salva (Minhas vozes › ⭐ Profissional).
O serviço transcreve (Whisper), treina um LoRA (~90 MB por voz, guardado no volume `zayed-voz-cache`) e mede a
semelhança antes e depois. No teste com 16 min de áudio: 82% → 90% de semelhança, ~7 min de GPU (~US$ 0,09).
Cobra `pro_cost` tokens (padrão 40.000) e devolve se o treino falhar. Coloque o endereço do `modal_train.py`
em Ajustes › "Endereço do serviço de clonagem profissional".

Coloque os dois endereços `https://...modal.run` e a senha em **Administração › Ajustes**.
A primeira chamada depois de um tempo parado demora mais (a máquina liga e carrega o modelo, ~30–70 s);
com a máquina ligada, uma fala de 7 s sai em ~10 s.

**Onde rodar a GPU** (custo fixo, sem taxa por uso):
- aluguel por hora/mês: RunPod, Vast.ai, Lambda, TensorDock (uma RTX 3090/4090 ou A4000 já basta);
- servidor dedicado com GPU;
- um PC seu com placa NVIDIA de 8 GB+ ligado 24 h.

Deixe a porta 8800 aberta só para o IP do painel (firewall) e use sempre o `ENGINE_TOKEN`.

## Uso responsável

O cliente precisa declarar que a voz é dele ou que tem autorização da pessoa; a data e o IP do consentimento ficam
gravados em cada voz. Só coloque na biblioteca vozes suas ou de locutores que autorizaram por escrito.
