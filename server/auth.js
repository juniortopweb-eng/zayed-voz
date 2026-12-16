import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { db, getSecret, num, fail, wrap } from './db.js';
import { isOwner, isAdmin, accountState, ledger } from './tokens.js';

const SECRET = getSecret();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Chave de API: outros sistemas (como o Zayed AI) usam a conta sem login. Guardamos só o resumo (hash) da chave.
const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!cols.includes('api_key_hash')) db.exec('ALTER TABLE users ADD COLUMN api_key_hash TEXT');
if (!cols.includes('api_key_hint')) db.exec('ALTER TABLE users ADD COLUMN api_key_hint TEXT');
const keyHash = (k) => crypto.createHash('sha256').update(k).digest('hex');

const sign = (u) => jwt.sign({ sub: u.id }, SECRET, { expiresIn: '30d' });

export function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, owner: isOwner(u), admin: isAdmin(u), ...accountState(u.id) };
}

// Limite de tentativas de login por IP (10 a cada 15 minutos).
const attempts = new Map();
function limited(ip) {
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter((t) => now - t < 15 * 60000);
  attempts.set(ip, list);
  return list.length >= 10;
}
const hit = (ip) => attempts.get(ip)?.push(Date.now()) ?? attempts.set(ip, [Date.now()]);

export const authRouter = Router();

authRouter.post('/register', wrap(async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!name) throw fail(400, 'Informe seu nome.');
  if (!EMAIL_RE.test(email)) throw fail(400, 'E-mail inválido.');
  if (password.length < 8) throw fail(400, 'A senha precisa ter pelo menos 8 caracteres.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw fail(409, 'Já existe uma conta com esse e-mail. Entre com ela.');
  if (limited(req.ip)) throw fail(429, 'Muitas tentativas. Espere alguns minutos.');
  hit(req.ip);
  const hash = await bcrypt.hash(password, 10);
  const { lastInsertRowid } = db.prepare('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)').run(name, email, hash);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid);
  const gift = num('signup_tokens');
  if (gift > 0 && !isOwner(u)) ledger(u.id, gift, 'bonus', 'Presente de boas-vindas');
  res.status(201).json({ token: sign(u), user: publicUser(u) });
}));

authRouter.post('/login', wrap(async (req, res) => {
  if (limited(req.ip)) throw fail(429, 'Muitas tentativas. Espere alguns minutos.');
  const email = String(req.body?.email || '').trim().toLowerCase();
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!u || !(await bcrypt.compare(String(req.body?.password || ''), u.password_hash))) {
    hit(req.ip);
    throw fail(401, 'E-mail ou senha incorretos.');
  }
  if (u.blocked) throw fail(403, 'Esta conta está bloqueada. Fale com o suporte.');
  res.json({ token: sign(u), user: publicUser(u) });
}));

/** Exige login em todas as rotas seguintes. */
export function requireAuth(req, res, next) {
  const h = req.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  try {
    const u = token.startsWith('zv_')
      ? db.prepare('SELECT * FROM users WHERE api_key_hash = ?').get(keyHash(token))
      : db.prepare('SELECT * FROM users WHERE id = ?').get(jwt.verify(token, SECRET).sub);
    if (!u || u.blocked) throw new Error();
    req.user = u;
    next();
  } catch {
    res.status(401).json({ error: 'Entre na sua conta de novo.' });
  }
}
export const adminOnly = (req, res, next) => (isAdmin(req.user) ? next() : res.status(403).json({ error: 'Só administradores.' }));
export const ownerOnly = (req, res, next) => (isOwner(req.user) ? next() : res.status(403).json({ error: 'Só o dono da plataforma.' }));

authRouter.get('/me', requireAuth, (req, res) => res.json(publicUser(req.user)));

// Chave de API da conta (aparece inteira só na hora de criar).
authRouter.get('/api-key', requireAuth, (req, res) => res.json({ has: !!req.user.api_key_hash, hint: req.user.api_key_hint || '' }));
authRouter.post('/api-key', requireAuth, (req, res) => {
  const key = `zv_${crypto.randomBytes(24).toString('hex')}`;
  const hint = `zv_••••${key.slice(-4)}`;
  db.prepare('UPDATE users SET api_key_hash = ?, api_key_hint = ? WHERE id = ?').run(keyHash(key), hint, req.user.id);
  res.status(201).json({ key, hint });
});
authRouter.delete('/api-key', requireAuth, (req, res) => {
  db.prepare('UPDATE users SET api_key_hash = NULL, api_key_hint = NULL WHERE id = ?').run(req.user.id);
  res.json({ ok: true });
});

authRouter.put('/password', requireAuth, wrap(async (req, res) => {
  const { current, password } = req.body || {};
  if (!(await bcrypt.compare(String(current || ''), req.user.password_hash))) throw fail(400, 'A senha atual está errada.');
  if (String(password || '').length < 8) throw fail(400, 'A nova senha precisa ter pelo menos 8 caracteres.');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await bcrypt.hash(String(password), 10), req.user.id);
  res.json({ ok: true });
}));
