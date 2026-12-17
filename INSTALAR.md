# Publicar o Zayed Voz no servidor (rodrigomarques.click/zayed-voz/)

O Zayed Voz é um sistema **separado** do Zayed AI: tem login, contas, planos e Pix próprios, e usa o nosso
motor de voz (na Modal). Ele **substitui** a página que existe hoje em `/zayed-voz/` (aquela que entra com o
login do Zayed AI e mostra "MiniMax — ativa"). Apague ou renomeie essa página antiga antes.

Código: repositório privado **github.com/juniortopweb-eng/zayed-voz** (peça acesso ao dono).

## 1. Instalar (uma vez)

Precisa de **Node 22.13 ou mais novo**, **ffmpeg** e **git** no servidor (os mesmos do Zayed AI).

```bash
sudo mkdir -p /opt/zayed-voz && sudo chown $USER /opt/zayed-voz
git clone https://github.com/juniortopweb-eng/zayed-voz.git /opt/zayed-voz
cd /opt/zayed-voz
npm ci --omit=dev
cp .env.example .env
nano .env
```

No `.env`, preencha:

| Campo | O que colocar |
|---|---|
| `PORT` | `3100` (ou outra porta livre; o Zayed AI usa outra) |
| `OWNER_EMAIL` | o e-mail do dono. Essa conta é a administradora, com uso ilimitado |
| `ENGINE_TOKEN` | a senha dos motores, que o dono passa (é o `ENGINE_TOKEN` da Modal) |
| `MP_ACCESS_TOKEN` | o Access Token de produção do Mercado Pago (Pix) |
| `PUBLIC_URL` | `https://rodrigomarques.click/zayed-voz` |
| `TRUST_PROXY` | `1` |
| `BASE_PATH` | `/zayed-voz` (só se o Nginx **não** tirar a pasta do endereço; veja o passo 2) |

Os endereços dos motores (`ENGINE_URL`, `TRAIN_URL`, `DESIGN_URL`) já vêm certos no `.env.example`.

Deixar rodando sempre (PM2, igual ao Zayed AI):

```bash
pm2 start server/index.js --name zayed-voz --cwd /opt/zayed-voz
pm2 save
```

Teste na própria máquina: `curl http://127.0.0.1:3100/api/public/plans` deve mostrar os planos.

## 2. Ligar o endereço /zayed-voz/ ao Node

Escolha **um** dos dois jeitos.

### Jeito A (recomendado): Nginx repassa a pasta para o Node

```nginx
location = /zayed-voz { return 301 /zayed-voz/; }
location /zayed-voz/ {
    proxy_pass http://127.0.0.1:3100/;      # a barra no fim tira /zayed-voz do endereço
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 720s;                 # áudios longos levam minutos
    proxy_buffering off;
    client_max_body_size 260m;               # gravações e treino de voz
}
```

Depois: `sudo nginx -t && sudo systemctl reload nginx`. Com esse jeito, **não** coloque `BASE_PATH` no `.env`.
(Se usar `proxy_pass http://127.0.0.1:3100;` sem a barra no fim, aí coloque `BASE_PATH=/zayed-voz`.)

### Jeito B: ponte PHP (como a `/zayed/index.php` do Zayed AI)

Use só se não der para mexer no Nginx.

1. Copie a pasta `public/` do projeto para a pasta `/zayed-voz/` do site.
2. Copie `deploy/ponte.php` para `/zayed-voz-api/index.php` no site (a ponte repassa para `127.0.0.1:3100`).
3. No `public/index.html` copiado, antes de `<script type="module" ...>`, coloque:
   `<script>window.__ZV_API__ = '/zayed-voz-api/index.php?p=/api';</script>`
4. No `.env`, coloque `PIX_NOTIFY_URL=https://rodrigomarques.click/zayed-voz-api/index.php?p=/api/public/pix`
   (é por onde o Mercado Pago avisa que o Pix foi pago).
5. No PHP, aumente `upload_max_filesize` e `post_max_size` para `260M` e `max_execution_time` para `720`.

## 3. Primeiro acesso

1. Abra `https://rodrigomarques.click/zayed-voz/` e clique em **Criar conta grátis** com o e-mail do `OWNER_EMAIL`.
2. Em **Administração › Ajustes**, confira se o motor aparece ligado (endereço do motor 3).
3. Para ligar o Zayed AI: no Zayed Voz, **Minha conta › Gerar chave** e copie a chave (`zv_...`).
   No Zayed AI, **Agentes de voz › Ligar Zayed Voz**: cole o endereço e a chave. Endereço:
   - se o Zayed AI roda na mesma máquina: `http://127.0.0.1:3100` (mais rápido, funciona nos dois jeitos);
   - se não: `https://rodrigomarques.click/zayed-voz` (só no jeito A).

## 4. Atualizar para uma versão nova

```bash
cd /opt/zayed-voz
git pull                 # .env e data/ não estão no GitHub: continuam intactos
npm ci --omit=dev
pm2 restart zayed-voz
```

No jeito B, copie de novo a pasta `public/` para o site. Não altere os arquivos do sistema no servidor: as
atualizações substituem tudo.

**Cloudflare:** os arquivos da tela levam a versão (`?v=...`), então cada atualização chega mesmo com cache.
Se ainda aparecer a tela antiga, limpe o cache (Caching › Purge Everything). Não deixe o Cloudflare guardar o
`index.html`.

## 5. Backup

Tudo fica em `/opt/zayed-voz/data` (banco `zayed-voz.db`, gravações de referência e áudios). Faça cópia diária:

```bash
tar czf /root/backup-zayed-voz-$(date +%F).tgz -C /opt/zayed-voz data
```
