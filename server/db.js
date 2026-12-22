import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
export const AUDIO_DIR = path.join(DATA_DIR, 'audio');
fs.mkdirSync(AUDIO_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'zayed-voz.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    is_admin      INTEGER NOT NULL DEFAULT 0,
    blocked       INTEGER NOT NULL DEFAULT 0,
    tokens        INTEGER NOT NULL DEFAULT 0,
    plan_id       INTEGER,
    plan_until    TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Vozes: a gravação de referência (ref) é a voz. public = voz pronta da plataforma, para todos.
  CREATE TABLE IF NOT EXISTS voices (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    ref         TEXT NOT NULL,
    seconds     INTEGER NOT NULL DEFAULT 0,
    language    TEXT NOT NULL DEFAULT 'pt',
    description TEXT NOT NULL DEFAULT '',
    public      INTEGER NOT NULL DEFAULT 0,
    temp        INTEGER NOT NULL DEFAULT 0, -- voz instantânea: apagada sozinha em 24 h se não for salva
    consent_at  TEXT,
    consent_ip  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Favoritas da biblioteca de vozes prontas.
  CREATE TABLE IF NOT EXISTS favorites (
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    voice_id INTEGER NOT NULL REFERENCES voices(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, voice_id)
  );

  -- Áudios gerados (histórico).
  CREATE TABLE IF NOT EXISTS generations (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL DEFAULT 'tts',
    voice_id   INTEGER,
    voice_name TEXT NOT NULL,
    model      TEXT NOT NULL,
    text       TEXT NOT NULL,
    chars      INTEGER NOT NULL,
    tokens     INTEGER NOT NULL,
    settings   TEXT NOT NULL DEFAULT '{}',
    file       TEXT NOT NULL,
    mime       TEXT NOT NULL DEFAULT 'audio/mpeg',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_gen_user ON generations (user_id, id);

  -- Extrato de tokens.
  CREATE TABLE IF NOT EXISTS ledger (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    delta      INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger (user_id, id);

  CREATE TABLE IF NOT EXISTS plans (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    tokens      INTEGER NOT NULL,
    max_voices  INTEGER NOT NULL,
    active      INTEGER NOT NULL DEFAULT 1,
    sort        INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS packs (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    tokens      INTEGER NOT NULL,
    active      INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS payments (
    id           INTEGER PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL,
    item_id      INTEGER NOT NULL,
    description  TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    status       TEXT NOT NULL DEFAULT 'pending',
    provider     TEXT,
    provider_id  TEXT,
    pix_code     TEXT,
    pix_qr       TEXT,
    expires_at   TEXT,
    paid_at      TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Uso do motor (relatório).
  CREATE TABLE IF NOT EXISTS usage (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    units      INTEGER NOT NULL DEFAULT 0,
    tokens     INTEGER NOT NULL DEFAULT 0,
    cost       REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Cupons do dono: quem tem o código pega quantos tokens quiser, sem pagar. Não expiram (só desativando).
  CREATE TABLE IF NOT EXISTS coupons (
    id           INTEGER PRIMARY KEY,
    code         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    note         TEXT NOT NULL DEFAULT '',
    active       INTEGER NOT NULL DEFAULT 1,
    uses         INTEGER NOT NULL DEFAULT 0,
    tokens_given INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Bancos criados antes da voz instantânea.
if (!db.prepare('PRAGMA table_info(voices)').all().some((c) => c.name === 'temp')) db.exec('ALTER TABLE voices ADD COLUMN temp INTEGER NOT NULL DEFAULT 0');
// Clonagem profissional (treino por voz): situação, chave da voz treinada no motor e resultado do treino.
for (const col of ['pro_status', 'pro_key', 'pro_info']) {
  if (!db.prepare('PRAGMA table_info(voices)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE voices ADD COLUMN ${col} TEXT`);
}

// Planos e pacotes iniciais (editáveis em Administração).
if (!db.prepare('SELECT 1 FROM plans LIMIT 1').get()) {
  const ins = db.prepare('INSERT INTO plans (name, price_cents, tokens, max_voices, sort) VALUES (?, ?, ?, ?, ?)');
  // Preços pensados para ficar 10–15% abaixo da MiniMax em reais (1 token = 1 caractere; 1 min ≈ 830 tokens).
  ins.run('Starter', 2490, 100000, 10, 1);
  ins.run('Creator', 6990, 330000, 30, 2);
  ins.run('Standard', 13990, 750000, 50, 3);
  ins.run('Pro', 29990, 1500000, 100, 4);
}
if (!db.prepare('SELECT 1 FROM packs LIMIT 1').get()) {
  const ins = db.prepare('INSERT INTO packs (name, price_cents, tokens) VALUES (?, ?, ?)');
  ins.run('50 mil tokens', 1990, 50000);
  ins.run('200 mil tokens', 6990, 200000);
  ins.run('1 milhão de tokens', 29990, 1000000);
}

const DEFAULTS = {
  signup_tokens: '3000', // presente de boas-vindas (dá para clonar e ainda testar a fala)
  free_voices: '1', // vozes próprias sem plano
  clone_cost: '500', // tokens por clonagem
  server_month_cost: '0', // custo fixo do servidor com GPU por mês (R$), para o relatório de lucro
  engine_url: '', // endereço do motor de voz (pasta engine/)
  engine_token: '', // senha combinada com o motor
  design_url: '', // endereço do motor de design de voz (engine/design_server.py)
  design_cost: '200', // tokens por pedido de criação de voz com IA (cada pedido gera de 1 a 3 opções)
  train_url: '', // endereço do serviço de clonagem profissional (engine/modal_train.py)
  free_max_chars: '300', // caracteres por áudio no plano grátis
  pro_cost: '40000', // tokens por clonagem profissional (treino de uma voz)
  mp_token: '',
};
/** Ajustes da plataforma (Administração › Ajustes), com os padrões. */
export function setting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : DEFAULTS[key] ?? '';
}
export const num = (key) => Number(setting(key)) || 0;
export function setSetting(key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, String(value));
}
export const SETTING_KEYS = Object.keys(DEFAULTS);

export function getSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const f = path.join(DATA_DIR, 'secret.key');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(48).toString('hex'));
  return fs.readFileSync(f, 'utf8').trim();
}

export const fail = (status, message) => Object.assign(new Error(message), { status });
export const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (err) {
    if (!err.status) console.error('[zayed-voz]', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Erro interno. Tente novamente.' });
  }
};
