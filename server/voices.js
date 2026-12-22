// Estúdio de voz: texto para fala, clonagem, biblioteca de vozes prontas e histórico.
import express, { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, num, fail, wrap, AUDIO_DIR } from './db.js';
import * as engine from './engine.js';
import { accountState, canSpend, spend, ledger, ttsTokens, logUsage, isAdmin } from './tokens.js';

export const voicesRouter = Router();

const MAX_CHARS = 5000;
const LANG_IDS = engine.LANGUAGES.map(([id]) => id);
const clampNum = (v, min, max, def) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Number(v))) : def);
const ext = (mime) => (mime === 'audio/wav' ? 'wav' : mime === 'audio/flac' ? 'flac' : 'mp3');

function saveAudio(userId, { buf, mime }) {
  const file = `${userId}-${crypto.randomBytes(10).toString('hex')}.${ext(mime)}`;
  fs.writeFileSync(path.join(AUDIO_DIR, file), buf);
  return file;
}
const genOut = (g) => ({
  id: g.id, kind: g.kind, voice_id: g.voice_id, voice_name: g.voice_name, model: g.model, text: g.text, chars: g.chars, tokens: g.tokens,
  settings: JSON.parse(g.settings || '{}'), mime: g.mime, created_at: g.created_at,
});
function addGeneration(userId, g) {
  const { lastInsertRowid } = db.prepare(`INSERT INTO generations (user_id, kind, voice_id, voice_name, model, text, chars, tokens, settings, file, mime)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(userId, g.kind, g.voice_id, g.voice_name, engine.MODEL_NAME, g.text, g.chars, g.tokens, JSON.stringify(g.settings || {}), g.file, g.mime);
  return genOut(db.prepare('SELECT * FROM generations WHERE id = ?').get(lastInsertRowid));
}
const parseInfo = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const voiceOut = (v, favs) => ({
  id: v.id, name: v.name, seconds: v.seconds, language: v.language, description: v.description, public: !!v.public,
  favorite: favs ? favs.has(v.id) : undefined, created_at: v.created_at,
  pro: v.pro_status || null, pro_info: parseInfo(v.pro_info),
});

voicesRouter.get('/config', (req, res) => {
  engine.warm('motor');
  res.json({
    ready: engine.ready(),
    fake: engine.FAKE(),
    model: engine.MODEL_NAME,
    languages: engine.LANGUAGES.map(([id, name]) => ({ id, name })),
    max_chars: MAX_CHARS,
    clone_cost: num('clone_cost'),
    design_ready: engine.designReady(),
    design_fake: engine.DESIGN_FAKE(),
    design_cost: num('design_cost'),
    pro_ready: engine.trainReady(),
    pro_cost: num('pro_cost'),
  });
});

// ---------- biblioteca (vozes públicas da plataforma) ----------
voicesRouter.get('/library', (req, res) => {
  const favs = new Set(db.prepare('SELECT voice_id FROM favorites WHERE user_id = ?').all(req.user.id).map((r) => r.voice_id));
  res.json(db.prepare('SELECT * FROM voices WHERE public = 1 ORDER BY name').all().map((v) => voiceOut(v, favs)));
});
voicesRouter.post('/library/:id/favorite', (req, res) => {
  const v = db.prepare('SELECT id FROM voices WHERE id = ? AND public = 1').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'Voz não encontrada.' });
  const had = db.prepare('DELETE FROM favorites WHERE user_id = ? AND voice_id = ?').run(req.user.id, v.id).changes;
  if (!had) db.prepare('INSERT INTO favorites (user_id, voice_id) VALUES (?, ?)').run(req.user.id, v.id);
  res.json({ favorite: !had });
});

// ---------- minhas vozes ----------
voicesRouter.get('/voices', (req, res) => {
  res.json(db.prepare('SELECT * FROM voices WHERE user_id = ? AND public = 0 AND temp = 0 ORDER BY id DESC').all(req.user.id).map((v) => voiceOut(v)));
});

function checkSlots(userId) {
  const s = accountState(userId);
  if (s.voices >= s.max_voices) {
    throw fail(402, s.max_voices
      ? `Seu plano permite ${s.max_voices} ${s.max_voices === 1 ? 'voz própria' : 'vozes próprias'}. Apague uma ou mude de plano.`
      : 'Seu plano não inclui vozes próprias. Assine um plano em Planos e créditos.');
  }
}
const SAMPLE = {
  pt: 'Olá! Esta é a minha voz clonada no Zayed Voz. Ficou parecida?',
  en: 'Hello! This is my cloned voice on Zayed Voz. Does it sound like me?',
  es: '¡Hola! Esta es mi voz clonada en Zayed Voz. ¿Se parece a mí?',
};

// Clonar: o navegador manda o arquivo bruto no corpo (até 20 MB) e os dados na URL.
// public=1 (só administradores) cria uma voz pronta da plataforma, para todos os clientes.
// temp=1 é a voz instantânea: não ocupa vaga, não cobra a clonagem (só os caracteres da fala) e some em 24 h.
voicesRouter.post('/voices/clone', express.raw({ type: () => true, limit: '21mb' }), wrap(async (req, res) => {
  if (!engine.ready()) throw fail(409, 'O motor de voz ainda não foi ativado. Fale com o suporte.');
  const name = String(req.query.name || '').trim().slice(0, 60);
  if (!name) throw fail(400, 'Dê um nome para a voz.');
  if (req.query.consent !== '1') throw fail(400, 'Confirme que a voz é sua ou que você tem autorização da pessoa para cloná-la.');
  const pub = req.query.public === '1' && isAdmin(req.user);
  const temp = !pub && req.query.temp === '1';
  const language = LANG_IDS.includes(req.query.language) ? req.query.language : 'pt';
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 1000) throw fail(400, 'Envie a gravação da voz (10 segundos a 5 minutos).');
  const mime = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!mime.startsWith('audio/') && !mime.startsWith('video/')) throw fail(400, 'Envie um arquivo de áudio (MP3, M4A ou WAV) ou grave pelo navegador.');
  if (!pub && !temp) checkSlots(req.user.id);
  const cost = pub || temp ? 0 : num('clone_cost');
  canSpend(req.user.id, cost, 'clonar a voz');

  const ref = await engine.saveReference(buf, { denoise: req.query.denoise !== '0' });
  const { lastInsertRowid } = db.prepare(`INSERT INTO voices (user_id, name, ref, seconds, language, description, public, temp, consent_at, consent_ip)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)`).run(req.user.id, name, ref.file, ref.seconds, language, String(req.query.description || '').slice(0, 200), pub ? 1 : 0, temp ? 1 : 0, String(req.ip || '').slice(0, 60));
  const v = db.prepare('SELECT * FROM voices WHERE id = ?').get(lastInsertRowid);
  if (temp) return res.status(201).json({ voice: voiceOut(v), sample: null });
  if (req.query.sample === '0') { // pedido de outro sistema (chave de API): sem amostra
    const charged0 = spend(req.user.id, cost, 'clone', `Voz clonada: ${name}`);
    logUsage(req.user.id, 'clone', 1, charged0);
    return res.status(201).json({ voice: voiceOut(v), sample: null });
  }
  const charged = spend(req.user.id, cost, 'clone', `Voz clonada: ${name}`);
  logUsage(req.user.id, 'clone', 1, charged);
  // Amostra grátis para o cliente ouvir na hora.
  let sample = null;
  // Prévia grátis: até 300 caracteres (o dono não tem limite).
  const text = String(req.query.sample_text || '').trim().slice(0, accountState(req.user.id).unlimited ? Infinity : 300) || SAMPLE[language] || SAMPLE.en;
  try {
    const audio = await engine.speak({ ref: v.ref, text, language });
    sample = addGeneration(req.user.id, { kind: 'preview', voice_id: v.id, voice_name: name, text, chars: text.length, tokens: 0, file: saveAudio(req.user.id, audio), mime: audio.mime });
  } catch (e) {
    console.warn('[voz] não consegui gerar a amostra:', e.message);
  }
  res.status(201).json({ voice: voiceOut(v), sample });
}));

// Guardar a voz instantânea em Minhas vozes (aí sim ocupa vaga e cobra a clonagem).
voicesRouter.post('/voices/:id/keep', wrap(async (req, res) => {
  const v = db.prepare('SELECT * FROM voices WHERE id = ? AND user_id = ? AND temp = 1').get(req.params.id, req.user.id);
  if (!v) throw fail(404, 'Essa voz instantânea expirou. Envie o áudio de novo.');
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw fail(400, 'Dê um nome para a voz.');
  checkSlots(req.user.id);
  const cost = num('clone_cost');
  canSpend(req.user.id, cost, 'salvar a voz');
  db.prepare('UPDATE voices SET temp = 0, name = ? WHERE id = ?').run(name, v.id);
  const charged = spend(req.user.id, cost, 'clone', `Voz salva: ${name}`);
  logUsage(req.user.id, 'clone', 1, charged);
  res.json(voiceOut({ ...v, name, temp: 0 }));
}));

/** Apaga as vozes instantâneas com mais de 24 h (os áudios gerados continuam no histórico). */
function cleanTemp() {
  for (const v of db.prepare("SELECT id, ref FROM voices WHERE temp = 1 AND created_at < datetime('now', '-1 day')").all()) {
    db.prepare('DELETE FROM voices WHERE id = ?').run(v.id);
    fs.rm(engine.refPath(v.ref), () => {});
  }
}
cleanTemp();
setInterval(cleanTemp, 3600000).unref();

const ownVoice = (req) => {
  const v = db.prepare('SELECT * FROM voices WHERE id = ?').get(req.params.id);
  if (!v || (v.user_id !== req.user.id && !(v.public && isAdmin(req.user)))) throw fail(404, 'Voz não encontrada.');
  return v;
};
voicesRouter.patch('/voices/:id', wrap(async (req, res) => {
  const v = ownVoice(req);
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw fail(400, 'Dê um nome para a voz.');
  const description = req.body?.description !== undefined ? String(req.body.description).slice(0, 200) : v.description;
  db.prepare('UPDATE voices SET name = ?, description = ? WHERE id = ?').run(name, description, v.id);
  res.json(voiceOut({ ...v, name, description }));
}));
voicesRouter.delete('/voices/:id', wrap(async (req, res) => {
  const v = ownVoice(req);
  db.prepare('DELETE FROM voices WHERE id = ?').run(v.id);
  fs.rm(engine.refPath(v.ref), () => {});
  engine.trainDelete(v.pro_key);
  res.json({ ok: true });
}));

// ---------- clonagem profissional (treino por voz) ----------
// O cliente envia de 5 a 30 minutos de áudio da mesma voz; o treino roda na GPU (~20–40 min).
voicesRouter.post('/voices/:id/pro', express.raw({ type: () => true, limit: '250mb' }), wrap(async (req, res) => {
  if (!engine.trainReady()) throw fail(409, 'A clonagem profissional ainda não foi ativada. Fale com o suporte.');
  const v = ownVoice(req);
  if (v.temp) throw fail(400, 'Salve a voz em Minhas vozes antes de treinar.');
  if (v.pro_status === 'treinando') throw fail(409, 'Esta voz já está em treino. Aguarde terminar.');
  if (req.query.consent !== '1') throw fail(400, 'Confirme que a voz é sua ou que você tem autorização da pessoa.');
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 500 * 1024) throw fail(400, 'Envie um arquivo de áudio com pelo menos 5 minutos de fala.');
  const cost = num('pro_cost');
  canSpend(req.user.id, cost, 'a clonagem profissional');
  const key = `v${v.id}-${crypto.randomBytes(6).toString('hex')}`;
  await engine.trainStart({ key, buf, filename: String(req.query.filename || 'audio').slice(0, 80), language: v.language || 'pt' });
  if (v.pro_key && v.pro_key !== key) engine.trainDelete(v.pro_key); // treino anterior desta voz
  const charged = spend(req.user.id, cost, 'pro', `Clonagem profissional: ${v.name}`);
  db.prepare("UPDATE voices SET pro_status = 'treinando', pro_key = ?, pro_info = ?, consent_at = datetime('now'), consent_ip = ? WHERE id = ?")
    .run(key, JSON.stringify({ cobrado: charged, inicio: new Date().toISOString() }), req.ip, v.id);
  logUsage(req.user.id, 'pro', 1, charged);
  res.status(202).json(voiceOut(db.prepare('SELECT * FROM voices WHERE id = ?').get(v.id)));
}));

voicesRouter.get('/voices/:id/pro', wrap(async (req, res) => {
  const v = ownVoice(req);
  if (v.pro_status !== 'treinando') return res.json(voiceOut(v));
  const st = await engine.trainStatus(v.pro_key);
  const prev = parseInfo(v.pro_info) || {};
  if (st.status === 'pronta' || st.status === 'erro') {
    if (st.status === 'erro' && prev.cobrado) ledger(v.user_id, prev.cobrado, 'refund', `Devolução: treino de "${v.name}" falhou`);
    db.prepare('UPDATE voices SET pro_status = ?, pro_info = ? WHERE id = ?').run(st.status === 'pronta' ? 'pronta' : 'erro', JSON.stringify({ ...prev, ...st }), v.id);
  } else {
    db.prepare('UPDATE voices SET pro_info = ? WHERE id = ?').run(JSON.stringify({ ...prev, ...st }), v.id);
  }
  res.json(voiceOut(db.prepare('SELECT * FROM voices WHERE id = ?').get(v.id)));
}));

// Transcrição de áudio (o Zayed AI usa para ouvir as mensagens de voz dos clientes).
// shortcut: não desconta tokens aqui (o Zayed AI já cobra a transcrição do cliente dele); cobrar se virar recurso do site.
voicesRouter.post('/stt', express.raw({ type: () => true, limit: '25mb' }), wrap(async (req, res) => {
  if (!engine.ready()) throw fail(409, 'O motor de voz ainda não foi ativado. Fale com o suporte.');
  if (!Buffer.isBuffer(req.body) || req.body.length < 500) throw fail(400, 'Envie o áudio.');
  const mime = String(req.get('content-type') || 'audio/ogg').split(';')[0].trim();
  const language = LANG_IDS.includes(req.query.language) ? req.query.language : 'pt';
  res.json(await engine.transcribe(req.body, mime, language));
}));

voicesRouter.post('/warm/:which', (req, res) => {
  engine.warm(req.params.which === 'design' ? 'design' : 'motor');
  res.json({ ok: true });
});

// ---------- criar voz com IA (design) ----------
// As opções em português viram uma descrição em inglês, que é o que o modelo entende.
const DESIGN = {
  gender: { female: ['female', 'Feminina'], male: ['male', 'Masculina'] },
  pitch: { 'very low': ['very low-pitched voice', 'muito grave'], low: ['low-pitched voice', 'grave'], moderate: ['moderate pitch', 'tom médio'], high: ['high-pitched voice', 'aguda'] },
  speed: { slow: ['slowly', 'fala devagar'], moderate: ['at a moderate speed', 'ritmo normal'], fast: ['quickly', 'fala rápido'] },
  expr: { calm: ['calm and monotone', 'calma'], natural: ['slightly expressive and natural', 'natural'], lively: ['very expressive and animated', 'animada'] },
  quality: { studio: ['very high quality, with the speaker\'s voice sounding clear and very close up', 'estúdio'], room: ['good quality, with a little room echo', 'ambiente'], phone: ['lower quality, with some background noise', 'telefone'] },
};
const DEFAULT_DESIGN_TEXT = {
  pt: 'Olá! Esta é uma voz criada com inteligência artificial. Ela pode narrar vídeos, anúncios e histórias com naturalidade e clareza.',
  en: 'Hello! This voice was created with artificial intelligence. It can narrate videos, ads and stories naturally and clearly.',
  es: '¡Hola! Esta voz fue creada con inteligencia artificial. Puede narrar videos, anuncios e historias con naturalidad y claridad.',
};
const pickOpt = (group, v, def) => DESIGN[group][v] || DESIGN[group][def];

voicesRouter.post('/voices/design', wrap(async (req, res) => {
  if (!engine.designReady()) throw fail(409, 'A criação de voz com IA ainda não foi ativada. Fale com o suporte.');
  const b = req.body || {};
  const g = pickOpt('gender', b.gender, 'female');
  const pitch = pickOpt('pitch', b.pitch, 'moderate');
  const speed = pickOpt('speed', b.speed, 'moderate');
  const expr = pickOpt('expr', b.expr, 'natural');
  const quality = pickOpt('quality', b.quality, 'studio');
  const extra = String(b.extra || '').replace(/[^\x20-\x7E]/g, '').trim().slice(0, 200); // detalhes extras, em inglês
  const language = LANG_IDS.includes(b.language) ? b.language : 'pt';
  const text = String(b.text || '').trim().slice(0, 400) || DEFAULT_DESIGN_TEXT[language] || DEFAULT_DESIGN_TEXT.en;
  if (text.length < 60) throw fail(400, 'Use um texto de amostra com pelo menos 60 caracteres (uma ou duas frases), para a voz ficar bem definida.');
  const count = Math.max(1, Math.min(3, Number(b.count) || 1));
  const description = `A ${g[0]} speaker delivers a ${expr[0]} speech with a ${pitch[0]}, speaking ${speed[0]}. The recording is of ${quality[0]}.${extra ? ` ${extra}` : ''}`;
  const summary = [g[1], pitch[1], expr[1], speed[1]].join(', ');
  const cost = num('design_cost');
  canSpend(req.user.id, cost, 'criar a voz');

  const options = [];
  for (let i = 0; i < count; i++) {
    const wav = await engine.design({ description, text, seed: Math.floor(Math.random() * 2 ** 31) });
    let ref;
    try {
      ref = await engine.saveReference(wav, { denoise: false });
    } catch {
      continue; // amostra curta ou com falha: pula esta opção
    }
    const name = `Voz criada ${String.fromCharCode(65 + i)}`;
    const { lastInsertRowid } = db.prepare(`INSERT INTO voices (user_id, name, ref, seconds, language, description, temp, consent_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))`).run(req.user.id, name, ref.file, ref.seconds, language, `Criada com IA: ${summary}`);
    const v = db.prepare('SELECT * FROM voices WHERE id = ?').get(lastInsertRowid);
    const sample = addGeneration(req.user.id, { kind: 'preview', voice_id: v.id, voice_name: name, text, chars: text.length, tokens: 0, file: saveAudio(req.user.id, { buf: wav, mime: 'audio/wav' }), mime: 'audio/wav' });
    options.push({ voice: voiceOut(v), sample });
  }
  if (!options.length) throw fail(422, 'Não consegui criar a voz desta vez. Tente de novo ou mude as opções.');
  const charged = spend(req.user.id, cost, 'design', `Criação de voz com IA (${summary})`);
  logUsage(req.user.id, 'design', options.length, charged);
  res.status(201).json({ options, description });
}));

// ---------- texto para fala ----------
voicesRouter.post('/tts', wrap(async (req, res) => {
  const b = req.body || {};
  const text = String(b.text || '').trim();
  if (!text) throw fail(400, 'Escreva o texto.');
  const limit = accountState(req.user.id).max_chars;
  if (limit && text.length > limit) throw fail(400, `Seu plano permite até ${limit.toLocaleString('pt-BR')} caracteres por áudio (este texto tem ${text.length.toLocaleString('pt-BR')}). Divida o texto ou assine um plano.`);
  if (!engine.ready()) throw fail(409, 'O motor de voz ainda não foi ativado. Fale com o suporte.');
  const v = db.prepare('SELECT * FROM voices WHERE id = ? AND (user_id = ? OR public = 1)').get(Number(b.voice_id), req.user.id);
  if (!v) throw fail(404, 'Escolha uma voz.');
  const settings = {
    language: LANG_IDS.includes(b.language) ? b.language : v.language,
    exaggeration: clampNum(b.exaggeration, 0.25, 2, 0.5), // expressividade
    cfg: clampNum(b.cfg, 0, 1, 0.5), // fidelidade ao ritmo da gravação
    temperature: clampNum(b.temperature, 0.05, 1.5, 0.6), // variação
    speed: clampNum(b.speed, 0.5, 2, 1),
    pitch: Math.round(clampNum(b.pitch, -6, 6, 0)),
    format: ['mp3', 'wav', 'flac'].includes(b.format) ? b.format : 'mp3',
  };
  const tokens = ttsTokens(text.length);
  canSpend(req.user.id, tokens, 'gerar o áudio');
  const audio = await engine.speak({ ref: v.ref, voiceModel: v.pro_status === 'pronta' ? v.pro_key : undefined, text, ...settings });
  const charged = spend(req.user.id, tokens, 'tts', `Áudio com ${v.name} (${text.length} caracteres)`);
  logUsage(req.user.id, 'tts', text.length, charged);
  if (req.query.raw === '1') { // outro sistema (chave de API): devolve o próprio áudio
    res.set('X-Tokens', String(charged));
    return res.status(201).type(audio.mime).send(audio.buf);
  }
  res.status(201).json(addGeneration(req.user.id, { kind: 'tts', voice_id: v.id, voice_name: v.name, text, chars: text.length, tokens: charged, settings, file: saveAudio(req.user.id, audio), mime: audio.mime }));
}));

// ---------- histórico ----------
voicesRouter.get('/history', (req, res) => {
  const limit = 30;
  const page = Math.max(1, Number(req.query.page) || 1);
  const q = String(req.query.q || '').trim();
  const where = q ? 'AND (text LIKE ? OR voice_name LIKE ?)' : '';
  const args = q ? [req.user.id, `%${q}%`, `%${q}%`] : [req.user.id];
  const total = db.prepare(`SELECT COUNT(*) AS n FROM generations WHERE user_id = ? ${where}`).get(...args).n;
  const rows = db.prepare(`SELECT * FROM generations WHERE user_id = ? ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limit, (page - 1) * limit);
  res.json({ total, page, pages: Math.max(1, Math.ceil(total / limit)), items: rows.map(genOut) });
});
// Amostra para ouvir a voz na lista (a última prévia gerada; na voz própria, a gravação de referência se não houver prévia).
voicesRouter.get('/voices/:id/sample', (req, res) => {
  const v = db.prepare('SELECT * FROM voices WHERE id = ? AND (public = 1 OR user_id = ?)').get(req.params.id, req.user.id);
  if (!v) return res.status(404).json({ error: 'Voz não encontrada.' });
  const g = db.prepare("SELECT * FROM generations WHERE voice_id = ? AND kind = 'preview' ORDER BY id DESC LIMIT 1").get(v.id);
  res.set('Cache-Control', 'private, max-age=600');
  if (g && fs.existsSync(path.join(AUDIO_DIR, g.file))) return res.type(g.mime).sendFile(path.join(AUDIO_DIR, g.file));
  if (v.user_id === req.user.id && fs.existsSync(engine.refPath(v.ref))) return res.type('audio/wav').sendFile(engine.refPath(v.ref));
  res.status(404).json({ error: 'Esta voz ainda não tem amostra.' });
});

voicesRouter.get('/audio/:id', (req, res) => {
  const g = db.prepare('SELECT * FROM generations WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!g) return res.status(404).json({ error: 'Áudio não encontrado.' });
  res.set('Content-Type', g.mime);
  res.set('Cache-Control', 'private, max-age=86400');
  res.sendFile(path.join(AUDIO_DIR, g.file));
});
voicesRouter.delete('/history/:id', (req, res) => {
  const g = db.prepare('SELECT * FROM generations WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!g) return res.status(404).json({ error: 'Áudio não encontrado.' });
  db.prepare('DELETE FROM generations WHERE id = ?').run(g.id);
  fs.rm(path.join(AUDIO_DIR, g.file), () => {});
  res.json({ ok: true });
});
