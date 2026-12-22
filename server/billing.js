// Planos (30 dias, com tokens e vagas de voz) e pacotes de tokens, pagos por Pix no Mercado Pago.
import { Router } from 'express';
import crypto from 'node:crypto';
import { db, setting, fail, wrap } from './db.js';
import { ledger, accountState } from './tokens.js';

const MP = 'https://api.mercadopago.com';
const MP_TOKEN = () => setting('mp_token') || process.env.MP_ACCESS_TOKEN || '';
export const FAKE_PAY = () => !MP_TOKEN() && process.env.ZV_FAKE === '1';
export const payReady = () => !!MP_TOKEN() || FAKE_PAY();
const PIX_MINUTES = 30;
const reais = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export function validDoc(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (/^(\d)\1+$/.test(d)) return null;
  const calc = (base, w) => {
    const s = base.split('').reduce((a, n, i) => a + Number(n) * w[i], 0) % 11;
    return s < 2 ? 0 : 11 - s;
  };
  if (d.length === 11) {
    return calc(d.slice(0, 9), [10, 9, 8, 7, 6, 5, 4, 3, 2]) === +d[9] && calc(d.slice(0, 10), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]) === +d[10] ? { type: 'CPF', number: d } : null;
  }
  if (d.length === 14) {
    return calc(d.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === +d[12] && calc(d.slice(0, 13), [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === +d[13] ? { type: 'CNPJ', number: d } : null;
  }
  return null;
}

async function mp(path, init = {}) {
  let r;
  try {
    r = await fetch(MP + path, { ...init, headers: { Authorization: `Bearer ${MP_TOKEN()}`, 'Content-Type': 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(20000) });
  } catch {
    throw fail(422, 'Não consegui falar com o Mercado Pago agora. Tente de novo em instantes.');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.warn('[pix] Mercado Pago recusou:', r.status, j.message || '');
    const msg = `${j.message || ''} ${JSON.stringify(j.cause || '')}`.toLowerCase();
    const why = r.status === 401 ? 'o token de acesso está errado. Confira em Administração › Ajustes.'
      : msg.includes('identification') ? 'o CPF ou CNPJ não foi aceito.'
      : msg.includes('pix key') || msg.includes('without key') ? 'a conta que recebe ainda não tem chave Pix.'
      : j.message || `erro ${r.status}`;
    throw fail(422, `O Mercado Pago recusou: ${why}`);
  }
  return j;
}
function notifyUrl() {
  // Com a ponte PHP, o aviso precisa passar por ela: PIX_NOTIFY_URL=https://site/ponte/index.php?p=/api/public/pix
  if (String(process.env.PIX_NOTIFY_URL || '').startsWith('https://')) return process.env.PIX_NOTIFY_URL;
  const base = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '');
  return base.startsWith('https://') ? `${base}/api/public/pix` : '';
}

async function createPix(pay, payer) {
  const expires = new Date(Date.now() + PIX_MINUTES * 60000);
  if (FAKE_PAY()) return { provider: 'fake', provider_id: `fake-${pay.id}`, pix_code: `00020126-PIX-TESTE-ZAYEDVOZ-${pay.id}-${crypto.randomBytes(4).toString('hex')}`, pix_qr: null, expires };
  const [first, ...rest] = payer.name.split(/\s+/);
  const notify = notifyUrl();
  const j = await mp('/v1/payments', {
    method: 'POST',
    headers: { 'X-Idempotency-Key': `zayedvoz-${pay.id}` },
    body: JSON.stringify({
      transaction_amount: pay.amount_cents / 100,
      description: pay.description,
      payment_method_id: 'pix',
      external_reference: `zayedvoz-${pay.id}`,
      date_of_expiration: expires.toISOString().replace('Z', '+00:00'),
      ...(notify ? { notification_url: notify } : {}),
      payer: { email: payer.email, first_name: first, last_name: rest.join(' ') || first, identification: payer.doc },
    }),
  });
  if (j.status === 'rejected' || j.status === 'cancelled') throw fail(422, `O Mercado Pago recusou o Pix (${j.status_detail || j.status}). Tente com outro CPF ou e-mail de pagador.`);
  const t = j.point_of_interaction?.transaction_data || {};
  if (!t.qr_code) throw fail(422, 'O Mercado Pago não devolveu o código Pix. Confira se a conta tem uma chave Pix.');
  return { provider: 'mercadopago', provider_id: String(j.id), pix_code: t.qr_code, pix_qr: t.qr_code_base64 ? `data:image/png;base64,${t.qr_code_base64}` : null, expires };
}

/** Libera o que foi pago (uma vez só). */
export function settlePayment(id) {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(id);
  if (!p || p.status === 'paid') return;
  const ok = db.prepare("UPDATE payments SET status = 'paid', paid_at = datetime('now') WHERE id = ? AND status != 'paid'").run(id).changes;
  if (!ok) return;
  if (p.kind === 'plan') {
    const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(p.item_id);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(p.user_id);
    // Renovação do mesmo plano soma os dias; troca de plano começa agora.
    const from = u.plan_id === plan.id && u.plan_until && new Date(u.plan_until.replace(' ', 'T') + 'Z') > new Date() ? `'${u.plan_until}'` : "datetime('now')";
    db.prepare(`UPDATE users SET plan_id = ?, plan_until = datetime(${from}, '+30 days') WHERE id = ?`).run(plan.id, u.id);
    ledger(u.id, plan.tokens, 'plan', `Plano ${plan.name} (30 dias)`);
  } else {
    const pack = db.prepare('SELECT * FROM packs WHERE id = ?').get(p.item_id);
    ledger(p.user_id, pack.tokens, 'pack', `Pacote ${pack.name}`);
  }
}

async function refresh(p) {
  if (p.status !== 'pending') return p;
  if (p.provider === 'mercadopago' && MP_TOKEN()) {
    try {
      const j = await mp(`/v1/payments/${p.provider_id}`);
      if (j.status === 'approved') settlePayment(p.id);
      else if (['cancelled', 'rejected', 'refunded'].includes(j.status)) db.prepare("UPDATE payments SET status = 'failed' WHERE id = ?").run(p.id);
    } catch {}
  }
  if (p.expires_at && new Date(p.expires_at) < new Date()) db.prepare("UPDATE payments SET status = 'expired' WHERE id = ? AND status = 'pending'").run(p.id);
  return db.prepare('SELECT * FROM payments WHERE id = ?').get(p.id);
}

const planOut = (p) => ({ id: p.id, name: p.name, price_cents: p.price_cents, price: reais(p.price_cents), tokens: p.tokens, max_voices: p.max_voices, active: !!p.active });
const packOut = (p) => ({ id: p.id, name: p.name, price_cents: p.price_cents, price: reais(p.price_cents), tokens: p.tokens, active: !!p.active });
const payOut = (p) => ({
  id: p.id, kind: p.kind, description: p.description, amount: reais(p.amount_cents), status: p.status,
  pix_code: p.status === 'pending' ? p.pix_code : null, pix_qr: p.status === 'pending' ? p.pix_qr : null,
  expires_at: p.expires_at, paid_at: p.paid_at, created_at: p.created_at, fake: p.provider === 'fake',
});

// ---------- público: aviso do Mercado Pago ----------
export const billingPublic = Router();
billingPublic.post('/pix', wrap(async (req, res) => {
  const id = String(req.body?.data?.id || req.query['data.id'] || req.query.id || '');
  res.json({ ok: true });
  if (!id) return;
  const p = db.prepare("SELECT * FROM payments WHERE provider = 'mercadopago' AND provider_id = ?").get(id);
  if (p) await refresh(p); // confere direto no Mercado Pago: o aviso em si não é confiável
}));
billingPublic.get('/plans', (req, res) => {
  res.json({
    plans: db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY sort, price_cents').all().map(planOut),
    packs: db.prepare('SELECT * FROM packs WHERE active = 1 ORDER BY price_cents').all().map(packOut),
  });
});

// ---------- cliente ----------
export const billingRouter = Router();
billingRouter.get('/billing', (req, res) => {
  res.json({
    state: accountState(req.user.id),
    pay_ready: payReady(),
    plans: db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY sort, price_cents').all().map(planOut),
    packs: db.prepare('SELECT * FROM packs WHERE active = 1 ORDER BY price_cents').all().map(packOut),
  });
});
billingRouter.get('/billing/ledger', (req, res) => {
  res.json(db.prepare('SELECT delta, kind, note, created_at FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(req.user.id));
});
billingRouter.get('/billing/payments', (req, res) => {
  res.json(db.prepare('SELECT * FROM payments WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(req.user.id).map(payOut));
});
billingRouter.post('/billing/checkout', wrap(async (req, res) => {
  if (!payReady()) throw fail(409, 'Os pagamentos ainda não foram ativados. Fale com o suporte.');
  const b = req.body || {};
  const kind = b.kind === 'plan' ? 'plan' : 'pack';
  const item = db.prepare(`SELECT * FROM ${kind === 'plan' ? 'plans' : 'packs'} WHERE id = ? AND active = 1`).get(Number(b.item_id));
  if (!item) throw fail(404, 'Esse item não está mais à venda.');
  const name = String(b.name || '').trim();
  if (name.split(/\s+/).length < 2) throw fail(400, 'Informe o nome completo de quem paga.');
  const doc = validDoc(b.doc);
  if (!doc) throw fail(400, 'CPF ou CNPJ inválido.');
  const email = String(b.email || req.user.email).trim();
  const recent = db.prepare("SELECT COUNT(*) AS n FROM payments WHERE user_id = ? AND created_at > datetime('now', '-1 hour')").get(req.user.id).n;
  if (recent >= 10) throw fail(429, 'Muitos pedidos de pagamento. Espere um pouco.');
  const description = kind === 'plan' ? `Zayed Voz — Plano ${item.name}` : `Zayed Voz — ${item.name}`;
  const { lastInsertRowid } = db.prepare('INSERT INTO payments (user_id, kind, item_id, description, amount_cents) VALUES (?, ?, ?, ?, ?)')
    .run(req.user.id, kind, item.id, description, item.price_cents);
  const pay = db.prepare('SELECT * FROM payments WHERE id = ?').get(lastInsertRowid);
  try {
    const pix = await createPix(pay, { name, email, doc });
    db.prepare('UPDATE payments SET provider = ?, provider_id = ?, pix_code = ?, pix_qr = ?, expires_at = ? WHERE id = ?')
      .run(pix.provider, pix.provider_id, pix.pix_code, pix.pix_qr, pix.expires.toISOString(), pay.id);
  } catch (e) {
    db.prepare("UPDATE payments SET status = 'failed' WHERE id = ?").run(pay.id);
    throw e;
  }
  res.status(201).json(payOut(db.prepare('SELECT * FROM payments WHERE id = ?').get(pay.id)));
}));
billingRouter.get('/billing/payments/:id', wrap(async (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!p) throw fail(404, 'Pagamento não encontrado.');
  res.json(payOut(await refresh(p)));
}));
// Cupom do dono: soma os tokens pedidos sem pagamento. Tentativas erradas são limitadas para ninguém adivinhar códigos.
export const COUPON_MAX = 100_000_000;
const couponMiss = new Map(); // usuário -> [horários das tentativas erradas]
billingRouter.post('/billing/coupon', wrap(async (req, res) => {
  const now = Date.now();
  const misses = (couponMiss.get(req.user.id) || []).filter((t) => now - t < 3600_000);
  if (misses.length >= 10) throw fail(429, 'Muitas tentativas com cupom errado. Tente de novo daqui a uma hora.');
  const code = String(req.body?.code || '').trim();
  const tokens = Math.trunc(Number(req.body?.tokens) || 0);
  if (tokens < 1 || tokens > COUPON_MAX) throw fail(400, `Escolha de 1 a ${COUPON_MAX.toLocaleString('pt-BR')} tokens.`);
  const c = code && db.prepare('SELECT * FROM coupons WHERE code = ? AND active = 1').get(code);
  if (!c) {
    couponMiss.set(req.user.id, [...misses, now]);
    throw fail(400, 'Cupom inválido ou desativado.');
  }
  ledger(req.user.id, tokens, 'coupon', `Cupom ${c.code}`);
  db.prepare('UPDATE coupons SET uses = uses + 1, tokens_given = tokens_given + ? WHERE id = ?').run(tokens, c.id);
  res.json(accountState(req.user.id));
}));

// Modo de teste: simula o Pix pago.
billingRouter.post('/billing/payments/:id/fake-pay', wrap(async (req, res) => {
  const p = db.prepare("SELECT * FROM payments WHERE id = ? AND user_id = ? AND provider = 'fake'").get(req.params.id, req.user.id);
  if (!p || !FAKE_PAY()) throw fail(404, 'Pagamento de teste não encontrado.');
  settlePayment(p.id);
  res.json(payOut(db.prepare('SELECT * FROM payments WHERE id = ?').get(p.id)));
}));
