import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Carrega o .env (se existir) antes de qualquer módulo ler process.env.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
process.chdir(ROOT);

const { default: express } = await import('express');
const { authRouter, requireAuth } = await import('./auth.js');
const { voicesRouter } = await import('./voices.js');
const { billingRouter, billingPublic } = await import('./billing.js');
const { adminRouter } = await import('./admin.js');

const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
  next();
});
// O upload da clonagem vem como arquivo bruto; o resto é JSON.
app.use((req, res, next) => (req.path.endsWith('/voices/clone') || /\/voices\/\d+\/pro$/.test(req.path) ? next() : express.json({ limit: '1mb' })(req, res, next)));

app.use('/api/auth', authRouter);
app.use('/api/public', billingPublic);
app.use('/api', requireAuth, voicesRouter, billingRouter, adminRouter);
app.use('/api', (req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

const pub = path.join(ROOT, 'public');
app.use(express.static(pub, { extensions: ['html'] }));
app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(pub, 'index.html')));

const PORT = Number(process.env.PORT) || 3100;
const server = app.listen(PORT, () => console.log(`Zayed Voz rodando em http://localhost:${PORT}`));
// Gerar voz pode levar minutos (sobretudo sem GPU). O Node corta pedidos com mais de 5 minutos por padrão;
// aqui o limite fica um pouco acima do tempo máximo que esperamos pelo motor (10 min).
server.requestTimeout = 0; // textos longos (dono sem limite) podem levar vários minutos; o motor tem seu próprio prazo por parte
server.headersTimeout = 60 * 1000;
