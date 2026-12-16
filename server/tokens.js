// Saldo de tokens, plano e limites de cada conta. O dono da plataforma é ilimitado.
import { db, num, fail } from './db.js';

export function isOwner(u) {
  if (!u) return false;
  const email = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
  if (email) return u.email.toLowerCase() === email;
  return u.id === db.prepare('SELECT MIN(id) AS id FROM users').get().id;
}
export const isAdmin = (u) => isOwner(u) || !!u?.is_admin;

const userRow = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);

/** Plano em vigor (ou null). */
export function activePlan(u) {
  if (!u.plan_id || !u.plan_until || new Date(u.plan_until.replace(' ', 'T') + 'Z') < new Date()) return null;
  return db.prepare('SELECT * FROM plans WHERE id = ?').get(u.plan_id) || null;
}

export function accountState(userId) {
  const u = userRow(userId);
  const plan = activePlan(u);
  const owner = isOwner(u);
  return {
    unlimited: owner,
    tokens: u.tokens,
    plan: plan ? { id: plan.id, name: plan.name, until: u.plan_until } : null,
    max_voices: owner ? 9999 : plan ? plan.max_voices : num('free_voices'),
    // caracteres por áudio: 0 = sem limite (dono); plano pago 5.000; grátis, o valor do ajuste free_max_chars
    max_chars: owner ? 0 : plan ? 5000 : num('free_max_chars'),
    voices: db.prepare('SELECT COUNT(*) AS n FROM voices WHERE user_id = ? AND public = 0 AND temp = 0').get(userId).n,
  };
}

export function ledger(userId, delta, kind, note = '') {
  db.prepare('UPDATE users SET tokens = tokens + ? WHERE id = ?').run(delta, userId);
  db.prepare('INSERT INTO ledger (user_id, delta, kind, note) VALUES (?, ?, ?, ?)').run(userId, delta, kind, note);
}

/** Barra antes de chamar a MiniMax se o saldo não cobre o uso. */
export function canSpend(userId, n, what) {
  const s = accountState(userId);
  if (s.unlimited) return;
  if (s.tokens < n) {
    throw fail(402, `Saldo insuficiente para ${what}: precisa de ${n.toLocaleString('pt-BR')} tokens e você tem ${s.tokens.toLocaleString('pt-BR')}. Compre mais em Planos e créditos.`);
  }
}
export function spend(userId, n, kind, note) {
  if (accountState(userId).unlimited) return 0;
  ledger(userId, -n, kind, note);
  return n;
}

/** Tokens de um texto: 1 por caractere. */
export const ttsTokens = (chars) => Math.max(1, chars);

/** Registra o uso do motor, para o relatório. */
export function logUsage(userId, kind, units, tokens) {
  db.prepare('INSERT INTO usage (user_id, kind, units, tokens) VALUES (?, ?, ?, ?)').run(userId, kind, units, tokens);
}
