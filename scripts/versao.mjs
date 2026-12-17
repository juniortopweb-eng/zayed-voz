// Marca a versão (?v=AAAAMMDDhhmm) nos arquivos da tela no index.html, para o Cloudflare entregar os novos.
// Rode antes de cada envio que mexe em public/:  npm run versao
import fs from 'node:fs';
const p = new URL('../public/index.html', import.meta.url);
const d = new Date();
const v = [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join('');
const html = fs.readFileSync(p, 'utf8').replace(/(href|src)="((?:css|js)\/[^"?]+)(\?v=\d+)?"/g, `$1="$2?v=${v}"`);
fs.writeFileSync(p, html);
console.log(`versão ${v} marcada no index.html`);
