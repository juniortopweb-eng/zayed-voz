// Administração: clientes, tokens, planos, pacotes, ajustes do motor e dos pagamentos, relatório.
import { Router } from 'express';
import crypto from 'node:crypto';
import { db, setting, setSetting, num, fail, wrap, SETTING_KEYS } from './db.js';
import { adminOnly, ownerOnly } from './auth.js';
import { ledger, accountState, isOwner } from './tokens.js';
import { publicUser } from './auth.js';
import * as engine from './engine.js';
import { payReady, FAKE_PAY } from './billing.js';

export const adminRouter = Router();
adminRouter.use('/admin', adminOnly);

const mask = (v) => (v ? `••••${String(v).slice(-4)}` : '');

adminRouter.get('/admin/overview', wrap(async (req, res) => {
  const month = "created_at >= date('now', 'start of month')";
  const revenue = db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS c, COUNT(*) AS n FROM payments WHERE status = 'paid' AND paid_at >= date('now', 'start of month')`).get();
  res.json({
    users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
    users_month: db.prepare(`SELECT COUNT(*) AS n FROM users WHERE ${month}`).get().n,
    voices: db.prepare('SELECT COUNT(*) AS n FROM voices WHERE public = 0').get().n,
    public_voices: db.prepare('SELECT COUNT(*) AS n FROM voices WHERE public = 1').get().n,
    chars_month: db.prepare(`SELECT COALESCE(SUM(units), 0) AS n FROM usage WHERE kind = 'tts' AND ${month}`).get().n,
    clones_month: db.prepare(`SELECT COUNT(*) AS n FROM usage WHERE kind = 'clone' AND ${month}`).get().n,
    revenue_month_cents: revenue.c,
    sales_month: revenue.n,
    server_month_cost: num('server_month_cost'),
    engine: await engine.health(),
    pay_ready: payReady(),
    pay_fake: FAKE_PAY(),
    months: db.prepare(`SELECT strftime('%Y-%m', paid_at) AS month, SUM(amount_cents) AS cents, COUNT(*) AS n FROM payments
      WHERE status = 'paid' AND paid_at >= date('now', 'start of month', '-5 months') GROUP BY month ORDER BY month DESC`).all(),
  });
}));

// ---------- clientes ----------
adminRouter.get('/admin/users', (req, res) => {
  const q = String(req.query.q || '').trim();
  const rows = q
    ? db.prepare('SELECT * FROM users WHERE name LIKE ? OR email LIKE ? ORDER BY id DESC LIMIT 200').all(`%${q}%`, `%${q}%`)
    : db.prepare('SELECT * FROM users ORDER BY id DESC LIMIT 200').all();
  res.json(rows.map((u) => ({ ...publicUser(u), blocked: !!u.blocked, created_at: u.created_at })));
});
adminRouter.post('/admin/users/:id/tokens', wrap(async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!u) throw fail(404, 'Cliente não encontrado.');
  const delta = Math.trunc(Number(req.body?.delta) || 0);
  if (!delta) throw fail(400, 'Informe quantos tokens somar (ou tirar, com sinal de menos).');
  if (u.tokens + delta < 0) throw fail(400, 'O saldo não pode ficar negativo.');
  ledger(u.id, delta, 'admin', String(req.body?.note || 'Ajuste do administrador').slice(0, 120));
  res.json(accountState(u.id));
}));
adminRouter.post('/admin/users/:id/plan', wrap(async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!u) throw fail(404, 'Cliente não encontrado.');
  const planId = Number(req.body?.plan_id) || null;
  const days = Math.max(1, Math.min(3650, Number(req.body?.days) || 30));
  if (planId && !db.prepare('SELECT 1 FROM plans WHERE id = ?').get(planId)) throw fail(404, 'Plano não encontrado.');
  db.prepare(`UPDATE users SET plan_id = ?, plan_until = ${planId ? `datetime('now', '+${days} days')` : 'NULL'} WHERE id = ?`).run(planId, u.id);
  res.json(accountState(u.id));
}));
adminRouter.post('/admin/users/:id/block', ownerOnly, wrap(async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!u || isOwner(u)) throw fail(400, 'Não dá para bloquear essa conta.');
  db.prepare('UPDATE users SET blocked = ? WHERE id = ?').run(req.body?.blocked ? 1 : 0, u.id);
  res.json({ ok: true });
}));
adminRouter.post('/admin/users/:id/admin', ownerOnly, wrap(async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!u || isOwner(u)) throw fail(400, 'Não dá para mudar essa conta.');
  db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(req.body?.admin ? 1 : 0, u.id);
  res.json({ ok: true });
}));

// ---------- planos e pacotes ----------
const cents = (v) => Math.round(Number(String(v).replace(',', '.')) * 100);
adminRouter.get('/admin/catalog', (req, res) => {
  res.json({ plans: db.prepare('SELECT * FROM plans ORDER BY sort, price_cents').all(), packs: db.prepare('SELECT * FROM packs ORDER BY price_cents').all() });
});
adminRouter.post('/admin/catalog/:kind', ownerOnly, wrap(async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 40);
  const price = cents(b.price);
  const tokens = Math.trunc(Number(b.tokens));
  if (!name || !(price >= 100) || !(tokens > 0)) throw fail(400, 'Preencha nome, preço (mínimo R$ 1,00) e tokens.');
  if (req.params.kind === 'plans') {
    const maxVoices = Math.trunc(Number(b.max_voices));
    if (!(maxVoices >= 0)) throw fail(400, 'Informe quantas vozes próprias o plano permite.');
    if (b.id) db.prepare('UPDATE plans SET name = ?, price_cents = ?, tokens = ?, max_voices = ?, active = ? WHERE id = ?').run(name, price, tokens, maxVoices, b.active === false ? 0 : 1, Number(b.id));
    else db.prepare('INSERT INTO plans (name, price_cents, tokens, max_voices, sort) VALUES (?, ?, ?, ?, 99)').run(name, price, tokens, maxVoices);
  } else if (req.params.kind === 'packs') {
    if (b.id) db.prepare('UPDATE packs SET name = ?, price_cents = ?, tokens = ?, active = ? WHERE id = ?').run(name, price, tokens, b.active === false ? 0 : 1, Number(b.id));
    else db.prepare('INSERT INTO packs (name, price_cents, tokens) VALUES (?, ?, ?)').run(name, price, tokens);
  } else throw fail(404, 'Tipo inválido.');
  res.json({ ok: true });
}));

// ---------- ajustes ----------
const SECRET_KEYS = ['engine_token', 'mp_token'];
// ---------- cupons (só o dono) ----------
const couponOut = (c) => ({ ...c, active: !!c.active });
adminRouter.get('/admin/coupons', ownerOnly, (req, res) => {
  res.json(db.prepare('SELECT * FROM coupons ORDER BY id DESC').all().map(couponOut));
});
adminRouter.post('/admin/coupons', ownerOnly, wrap(async (req, res) => {
  // Sem código digitado: gera um difícil de adivinhar.
  const code = String(req.body?.code || '').trim().toUpperCase() || `ZV-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  if (!/^[A-Z0-9_-]{4,40}$/.test(code)) throw fail(400, 'O código pode ter de 4 a 40 letras, números, - ou _.');
  if (db.prepare('SELECT 1 FROM coupons WHERE code = ?').get(code)) throw fail(409, 'Já existe um cupom com esse código.');
  const { lastInsertRowid } = db.prepare('INSERT INTO coupons (code, note) VALUES (?, ?)').run(code, String(req.body?.note || '').trim().slice(0, 120));
  res.status(201).json(couponOut(db.prepare('SELECT * FROM coupons WHERE id = ?').get(lastInsertRowid)));
}));
adminRouter.post('/admin/coupons/:id', ownerOnly, wrap(async (req, res) => {
  const r = db.prepare('UPDATE coupons SET active = ? WHERE id = ?').run(req.body?.active ? 1 : 0, Number(req.params.id));
  if (!r.changes) throw fail(404, 'Cupom não encontrado.');
  res.json(couponOut(db.prepare('SELECT * FROM coupons WHERE id = ?').get(Number(req.params.id))));
}));

adminRouter.get('/admin/settings', ownerOnly, (req, res) => {
  const out = {};
  for (const k of SETTING_KEYS) out[k] = SECRET_KEYS.includes(k) ? mask(setting(k)) : setting(k);
  out.engine_url_env = process.env.ENGINE_URL || '';
  out.mp_env = !!process.env.MP_ACCESS_TOKEN;
  res.json(out);
});
adminRouter.put('/admin/settings', ownerOnly, wrap(async (req, res) => {
  const b = req.body || {};
  for (const k of SETTING_KEYS) {
    if (b[k] === undefined) continue;
    const v = String(b[k]).trim();
    if (SECRET_KEYS.includes(k) && v.startsWith('••••')) continue; // não mexeu no segredo
    if (['signup_tokens', 'free_voices', 'clone_cost', 'design_cost', 'pro_cost', 'free_max_chars', 'server_month_cost'].includes(k) && !(Number(v) >= 0)) throw fail(400, `Valor inválido em ${k}.`);
    if ((k === 'engine_url' || k === 'design_url' || k === 'train_url') && v && !/^https?:\/\//.test(v)) throw fail(400, 'O endereço do motor precisa começar com http:// ou https://');
    setSetting(k, v);
  }
  res.json({ ok: true, engine: await engine.health() });
}));
