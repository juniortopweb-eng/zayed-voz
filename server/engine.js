// Motor de voz próprio do Zayed Voz.
// O modelo (Chatterbox Multilingual, licença MIT) roda no serviço Python da pasta engine/,
// numa máquina com GPU NVIDIA. Aqui só conversamos com ele por HTTP.
// Clonar não treina nada: guardamos a gravação de referência e ela acompanha cada pedido de fala.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fetch, Agent, FormData } from 'undici';
import { setting, fail, DATA_DIR } from './db.js';

// O fetch padrão do Node desiste se a resposta não começar em 5 minutos. Sem GPU o motor pode levar mais,
// então o limite de cada pedido fica só no AbortSignal (10 minutos).
const slow = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

export const REF_DIR = path.join(DATA_DIR, 'refs');
fs.mkdirSync(REF_DIR, { recursive: true });

const URL_ = () => String(setting('engine_url') || process.env.ENGINE_URL || '').replace(/\/+$/, '');
const TOKEN = () => setting('engine_token') || process.env.ENGINE_TOKEN || '';
export const FAKE = () => !URL_() && process.env.ZV_FAKE === '1';
export const ready = () => !!URL_() || FAKE();
const DESIGN_URL = () => String(setting('design_url') || process.env.DESIGN_URL || '').replace(/\/+$/, '');
export const DESIGN_FAKE = () => !DESIGN_URL() && process.env.ZV_FAKE === '1';
export const designReady = () => !!DESIGN_URL() || DESIGN_FAKE();
const FFMPEG = () => process.env.FFMPEG_PATH || 'ffmpeg';

export const MODEL_NAME = 'Zayed Voz 1.0';
// Idiomas do Chatterbox Multilingual.
export const LANGUAGES = [
  ['pt', 'Português'], ['en', 'Inglês'], ['es', 'Espanhol'], ['fr', 'Francês'], ['it', 'Italiano'], ['de', 'Alemão'],
  ['nl', 'Holandês'], ['pl', 'Polonês'], ['ru', 'Russo'], ['tr', 'Turco'], ['ar', 'Árabe'], ['he', 'Hebraico'],
  ['hi', 'Hindi'], ['ja', 'Japonês'], ['ko', 'Coreano'], ['zh', 'Chinês'], ['el', 'Grego'], ['da', 'Dinamarquês'],
  ['fi', 'Finlandês'], ['no', 'Norueguês'], ['sv', 'Sueco'], ['ms', 'Malaio'], ['sw', 'Suaíli'],
];

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(FFMPEG(), ['-y', '-loglevel', 'error', ...args], { timeout: 180000 }, (e) => (e ? reject(e) : resolve()));
  });
}
const tmpFile = (ext) => path.join(REF_DIR, `tmp-${crypto.randomBytes(8).toString('hex')}.${ext}`);

/** Mede a duração (s) de um áudio com o ffmpeg. */
// O modelo só usa os primeiros ~10 s da referência. Procura o trecho de 10 s com mais fala
// e faz a gravação começar nele (no máximo 30 s guardados).
async function bestWindowFirst(file) {
  const total = await duration(file);
  const silences = await new Promise((resolve) => {
    execFile(FFMPEG(), ['-i', file, '-af', 'silencedetect=n=-38dB:d=0.15', '-f', 'null', '-'], { timeout: 60000 }, (e, o, err) => {
      const list = [];
      let start = null;
      for (const line of String(err).split('\n')) {
        const a = line.match(/silence_start: ([\d.]+)/);
        const b = line.match(/silence_end: ([\d.]+)/);
        if (a) start = +a[1];
        if (b && start !== null) { list.push([start, +b[1]]); start = null; }
      }
      if (start !== null) list.push([start, total]);
      resolve(list);
    });
  });
  const WIN = 10;
  let best = 0;
  if (total > WIN + 1) {
    let bestSpeech = -1;
    for (let t = 0; t + WIN <= total; t += 0.25) {
      const quiet = silences.reduce((acc, [a, b]) => acc + Math.max(0, Math.min(b, t + WIN) - Math.max(a, t)), 0);
      if (WIN - quiet > bestSpeech + 0.2) { bestSpeech = WIN - quiet; best = t; }
    }
  }
  const tmp = file.replace(/\.wav$/, '.tmp.wav');
  await ffmpeg(['-ss', best.toFixed(2), '-i', file, '-t', '30', tmp]);
  fs.renameSync(tmp, file);
}

function duration(file) {
  return new Promise((resolve) => {
    execFile(FFMPEG(), ['-i', file, '-f', 'null', '-'], { timeout: 60000 }, (e, out, err) => {
      const m = String(err).match(/Duration: (\d+):(\d+):([\d.]+)/);
      resolve(m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0);
    });
  });
}

/**
 * Prepara a gravação de referência de uma voz: converte para WAV 24 kHz mono, tira silêncios das pontas,
 * reduz ruído (opcional) e guarda até 30 s (o modelo usa os primeiros segundos). Devolve o nome do arquivo.
 */
export async function saveReference(buf, { denoise = true } = {}) {
  const src = tmpFile('in');
  fs.writeFileSync(src, buf);
  const file = `ref-${crypto.randomBytes(10).toString('hex')}.wav`;
  const out = path.join(REF_DIR, file);
  const filters = [
    'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.2',
    'areverse', 'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.2', 'areverse',
    // Pausas longas no meio viram pausas curtas: cabe mais fala no trecho que o modelo usa.
    'silenceremove=stop_periods=-1:stop_duration=0.5:stop_threshold=-45dB:stop_silence=0.3',
    // Limpeza suave: a forte deixa a voz abafada e muda o timbre.
    ...(denoise ? ['highpass=f=70', 'afftdn=nf=-42:nr=10'] : []),
    'loudnorm=I=-18:TP=-2:LRA=11',
  ].join(',');
  try {
    await ffmpeg(['-i', src, '-vn', '-ac', '1', '-ar', '24000', '-af', filters, '-t', '60', out]);
    await bestWindowFirst(out);
  } catch {
    throw fail(400, 'Não consegui ler esse arquivo. Envie MP3, M4A, WAV ou grave pelo navegador.');
  } finally {
    fs.rm(src, () => {});
  }
  const secs = await duration(out);
  if (secs < 5) {
    fs.rm(out, () => {});
    throw fail(400, 'A gravação tem fala de menos. Envie pelo menos 10 segundos de voz falando, sem música.');
  }
  return { file, seconds: Math.round(secs) };
}
export const refPath = (file) => path.join(REF_DIR, file);

/** Áudio de teste (tom curto em WAV), para o modo ZV_FAKE. */
function fakeWav(seconds, freq) {
  const rate = 24000;
  const n = Math.floor(rate * seconds);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 6000 * Math.min(1, (n - i) / 1200, i / 1200)), 44 + i * 2);
  return b;
}

/** Pede a fala ao motor. Devolve WAV. */
async function engineSpeak({ ref, voiceModel, text, language, exaggeration, cfg, temperature }) {
  if (FAKE()) return fakeWav(Math.min(8, 0.8 + text.length / 30), 220 + ((ref || voiceModel || '').length * 53) % 300);
  const form = new FormData();
  form.append('text', text);
  form.append('language', language);
  form.append('exaggeration', String(exaggeration));
  form.append('cfg_weight', String(cfg));
  form.append('temperature', String(temperature));
  if (voiceModel) form.append('voice_model', voiceModel); // voz treinada (clonagem profissional)
  else form.append('ref', new Blob([fs.readFileSync(refPath(ref))], { type: 'audio/wav' }), 'ref.wav');
  let r;
  try {
    r = await fetch(`${URL_()}/tts`, { method: 'POST', body: form, headers: TOKEN() ? { Authorization: `Bearer ${TOKEN()}` } : {}, signal: AbortSignal.timeout(600000), dispatcher: slow });
  } catch (e) {
    console.warn('[motor] sem resposta:', e?.name, e?.cause?.code || e?.cause?.name || e?.message);
    throw fail(503, e?.name === 'TimeoutError' ? 'O motor demorou demais para responder. Tente um texto mais curto.' : 'O motor de voz está desligado ou ocupado. Tente de novo em instantes.');
  }
  if (!r.ok) {
    let msg = '';
    try { msg = (await r.json()).detail || ''; } catch {}
    console.warn('[motor] recusou', r.status, msg);
    throw fail(r.status === 401 ? 500 : 422, r.status === 401 ? 'O motor de voz recusou a senha do servidor. Confira em Administração › Ajustes.' : `O motor de voz não gerou o áudio${msg ? `: ${msg}` : '.'}`);
  }
  return Buffer.from(await r.arrayBuffer());
}

/**
 * Texto para fala com uma voz (gravação de referência).
 * speed muda o ritmo sem mudar o tom; pitch muda o tom em semitons. format: mp3, wav ou flac.
 */
/** Divide um texto longo em blocos de até `max` caracteres, cortando em fim de frase. */
export function splitLong(text, max = 2500) {
  if (text.length <= max) return [text];
  const sentences = text.match(/[^.!?…\n]+[.!?…]*[\s\n]*|[\s\n]+/g) || [text];
  const parts = [];
  let cur = '';
  for (let sn of sentences) {
    while (sn.length > max) { // frase enorme sem pontuação: corta no último espaço
      const cut = sn.lastIndexOf(' ', max) > max / 2 ? sn.lastIndexOf(' ', max) : max;
      if (cur.trim()) { parts.push(cur.trim()); cur = ''; }
      parts.push(sn.slice(0, cut).trim());
      sn = sn.slice(cut);
    }
    if ((cur + sn).length > max && cur.trim()) { parts.push(cur.trim()); cur = ''; }
    cur += sn;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Junta vários WAV (mesmo formato) num só, com ffmpeg. */
async function joinWavs(wavs) {
  if (wavs.length === 1) return wavs[0];
  const files = wavs.map((w) => { const f = tmpFile('wav'); fs.writeFileSync(f, w); return f; });
  const list = tmpFile('txt');
  const out = tmpFile('wav');
  fs.writeFileSync(list, files.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
  try {
    await ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-ar', '24000', '-ac', '1', out]);
    return fs.readFileSync(out);
  } finally {
    [...files, list, out].forEach((f) => fs.rm(f, () => {}));
  }
}

export async function speak({ ref, voiceModel, text, language = 'pt', exaggeration = 0.5, cfg = 0.5, temperature = 0.8, speed = 1, pitch = 0, format = 'mp3' }) {
  // Texto longo: manda em blocos (cada um cabe no prazo do motor) e junta o áudio no final.
  const wavs = [];
  for (const part of splitLong(text)) wavs.push(await engineSpeak({ ref, voiceModel, text: part, language, exaggeration, cfg, temperature }));
  const wav = await joinWavs(wavs);
  const fmt = ['mp3', 'wav', 'flac'].includes(format) ? format : 'mp3';
  const mime = fmt === 'mp3' ? 'audio/mpeg' : fmt === 'wav' ? 'audio/wav' : 'audio/flac';
  const src = tmpFile('wav');
  const out = tmpFile(fmt);
  fs.writeFileSync(src, wav);
  // Pausas longas no meio da fala deixam a voz arrastada: nenhuma passa de ~0,3 s.
  const af = ['silenceremove=stop_periods=-1:stop_duration=0.3:stop_threshold=-40dB:stop_silence=0.25'];
  if (pitch) {
    const sr = wav.length > 28 ? wav.readUInt32LE(24) : 24000; // taxa do WAV (motor 1: 24 kHz, motor 2: 48 kHz)
    const k = 2 ** (pitch / 12);
    af.push(`asetrate=${sr}*${k.toFixed(5)}`, `aresample=${sr}`, `atempo=${(1 / k).toFixed(5)}`);
  }
  if (speed !== 1) af.push(`atempo=${speed}`);
  try {
    await ffmpeg(['-i', src, ...(af.length ? ['-af', af.join(',')] : []), ...(fmt === 'mp3' ? ['-b:a', '160k'] : []), out]);
    return { buf: fs.readFileSync(out), mime };
  } catch {
    // Sem ffmpeg no servidor: devolve o WAV original.
    return { buf: wav, mime: 'audio/wav' };
  } finally {
    fs.rm(src, () => {});
    fs.rm(out, () => {});
  }
}

/** Cria uma voz nova a partir de uma descrição (em inglês). Devolve o WAV da amostra. */
export async function design({ description, text, seed }) {
  if (DESIGN_FAKE()) return fakeWav(8, 180 + (seed % 7) * 45);
  if (!DESIGN_URL()) throw fail(409, 'A criação de voz com IA ainda não foi ativada. Fale com o suporte.');
  const form = new FormData();
  form.append('description', description);
  form.append('text', text);
  form.append('seed', String(seed));
  let r;
  try {
    r = await fetch(`${DESIGN_URL()}/design`, { method: 'POST', body: form, headers: TOKEN() ? { Authorization: `Bearer ${TOKEN()}` } : {}, signal: AbortSignal.timeout(600000), dispatcher: slow });
  } catch {
    throw fail(503, 'O motor de criação de voz está desligado ou ocupado. Tente de novo em instantes.');
  }
  if (!r.ok) {
    console.warn('[design] recusou', r.status);
    throw fail(422, 'O motor não conseguiu criar a voz. Tente outras opções.');
  }
  return Buffer.from(await r.arrayBuffer());
}

// ---------- clonagem profissional (engine/modal_train.py) ----------
const TRAIN_URL = () => String(setting('train_url') || process.env.TRAIN_URL || '').replace(/\/+$/, '');
export const TRAIN_FAKE = () => !TRAIN_URL() && process.env.ZV_FAKE === '1';
export const trainReady = () => !!TRAIN_URL() || TRAIN_FAKE();
const fakeTrain = new Map();
const auth = () => (TOKEN() ? { Authorization: `Bearer ${TOKEN()}` } : {});

export async function trainStart({ key, buf, filename, language }) {
  if (TRAIN_FAKE()) {
    fakeTrain.set(key, Date.now());
    return;
  }
  if (!TRAIN_URL()) throw fail(409, 'A clonagem profissional ainda não foi ativada. Fale com o suporte.');
  const form = new FormData();
  form.append('key', key);
  form.append('language', language);
  form.append('audio', new Blob([buf]), filename || 'audio');
  let r;
  try {
    r = await fetch(`${TRAIN_URL()}/train`, { method: 'POST', body: form, headers: auth(), signal: AbortSignal.timeout(600000), dispatcher: slow });
  } catch {
    throw fail(503, 'O serviço de treino não respondeu. Tente de novo em instantes.');
  }
  if (!r.ok) throw fail(502, 'O serviço de treino recusou o áudio. Tente de novo.');
}

export async function trainStatus(key) {
  if (TRAIN_FAKE()) {
    const t = fakeTrain.get(key);
    if (!t) return { status: 'erro', erro: 'Treino não encontrado.' };
    return Date.now() - t < 8000 ? { status: 'treinando', etapa: 'treinando', progresso: 50 } : { status: 'pronta', minutos: 10, semelhanca_antes: 0.8, semelhanca_depois: 0.9 };
  }
  const r = await fetch(`${TRAIN_URL()}/train/${key}`, { headers: auth(), signal: AbortSignal.timeout(30000), dispatcher: slow });
  if (!r.ok) throw fail(502, 'Não consegui consultar o treino agora.');
  return r.json();
}

export async function trainDelete(key) {
  if (!key || TRAIN_FAKE() || !TRAIN_URL()) return;
  await fetch(`${TRAIN_URL()}/voices/${key}`, { method: 'DELETE', headers: auth(), signal: AbortSignal.timeout(30000), dispatcher: slow }).catch(() => {});
}

/** Situação do motor (para o painel do administrador). */
// Acorda a máquina do motor (na Modal ela desliga quando fica parada e leva ~1 min para ligar).
/** Transcreve um áudio (mensagem de voz) no motor (Whisper). Devolve { text, seconds }. */
export async function transcribe(buf, mime = 'audio/ogg', language = 'pt') {
  if (FAKE()) return { text: 'Transcrição de teste: olá, eu queria saber o preço e quanto tempo demora para chegar.', seconds: 5 };
  const form = new FormData();
  form.append('language', language);
  form.append('audio', new Blob([buf], { type: mime }), 'audio');
  let r;
  try {
    r = await fetch(`${URL_()}/stt`, { method: 'POST', body: form, headers: TOKEN() ? { Authorization: `Bearer ${TOKEN()}` } : {}, signal: AbortSignal.timeout(300000), dispatcher: slow });
  } catch (e) {
    throw fail(503, 'O motor de voz está desligado ou ocupado. Tente de novo em instantes.');
  }
  if (!r.ok) {
    let msg = '';
    try { msg = (await r.json()).detail || ''; } catch {}
    throw fail(r.status === 401 ? 500 : 422, r.status === 401 ? 'O motor de voz recusou a senha do servidor. Confira em Administração › Ajustes.' : `O motor não transcreveu o áudio${msg ? `: ${msg}` : '.'}`);
  }
  const j = await r.json();
  return { text: String(j.text || '').trim(), seconds: Number(j.seconds) || 0 };
}

// Chamado quando o cliente abre o site: enquanto ele escolhe o áudio e digita, a máquina já liga.
const lastWarm = {};
export function warm(which = 'motor') {
  const url = which === 'design' ? DESIGN_URL() : URL_();
  if (!url || Date.now() - (lastWarm[which] || 0) < 4 * 60 * 1000) return;
  lastWarm[which] = Date.now();
  fetch(`${url}/health`, { headers: TOKEN() ? { Authorization: `Bearer ${TOKEN()}` } : {}, signal: AbortSignal.timeout(600000), dispatcher: slow, redirect: 'follow' })
    .then((r) => r.arrayBuffer())
    .catch(() => {});
}

export async function health() {
  if (FAKE()) return { ok: true, fake: true, device: 'simulado', model: MODEL_NAME };
  if (!URL_()) return { ok: false, error: 'Endereço do motor não configurado.' };
  try {
    const r = await fetch(`${URL_()}/health`, { headers: TOKEN() ? { Authorization: `Bearer ${TOKEN()}` } : {}, signal: AbortSignal.timeout(8000) });
    return r.ok ? { ok: true, ...(await r.json()) } : { ok: false, error: `O motor respondeu ${r.status}.` };
  } catch {
    return { ok: false, error: 'O motor não respondeu.' };
  }
}
