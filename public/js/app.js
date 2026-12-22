// Zayed Voz — painel do cliente e do administrador (sem framework, rotas por #).
// Endereço da API: 'api' (relativo, serve na raiz ou numa pasta) ou uma ponte, ex.: window.__ZV_API__ = '/ponte/index.php?p=/api'.
const API = (window.__ZV_API__ || 'api').replace(/\/+$/, '');
/** Na ponte, o caminho inteiro (com a consulta) vai codificado dentro de p=. */
const apiUrl = (path) => {
  const i = API.indexOf('?p=');
  return i < 0 ? `${API}${path}` : `${API.slice(0, i)}?p=${encodeURIComponent(API.slice(i + 3) + path)}`;
};
const state = { token: localStorage.getItem('zv_token') || '', user: null, config: null, myVoices: null, library: null, pick: null };

// ---------- utilidades ----------
/** Cria elementos com segurança (texto sempre como texto). */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
const $ = (sel, root = document) => root.querySelector(sel);
const fmt = (n) => Number(n || 0).toLocaleString('pt-BR');
// Limite de caracteres por áudio da conta (0 = sem limite, como o dono).
const maxChars = () => state.user?.max_chars || 0;
const limitAttr = () => (maxChars() ? { maxlength: maxChars() } : {});
const charCount = (n) => `${fmt(n)}${maxChars() ? ` / ${fmt(maxChars())}` : ''} caracteres${maxChars() ? '' : ' · sem limite'}`;
const toDate = (s) => new Date(String(s).replace(' ', 'T') + (/Z|[+-]\d\d:\d\d$/.test(String(s)) ? '' : 'Z'));
const when = (s) => toDate(s).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const day = (s) => toDate(s).toLocaleDateString('pt-BR');
function toast(msg, err = false) {
  const d = h('div', { class: err ? 'err' : '' }, msg);
  $('#toast').append(d);
  setTimeout(() => d.remove(), err ? 6000 : 3500);
}
/** Aviso com botão "Desfazer": a ação só acontece se ninguém desfizer em `secs` segundos. */
function undoToast(msg, { onUndo, onCommit, secs = 8 }) {
  let done = false;
  const bar = h('i', { class: 'undo-bar', style: `animation-duration:${secs}s` });
  const d = h('div', { class: 'undo' }, h('span', {}, msg), h('button', { class: 'link', onclick: () => { if (done) return; done = true; d.remove(); onUndo(); } }, 'Desfazer'), bar);
  $('#toast').append(d);
  setTimeout(() => { d.remove(); if (!done) { done = true; onCommit(); } }, secs * 1000);
}
const initials = (name) => name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
const hue = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
const avatar = (name) => h('div', { class: 'avatar', style: `background:hsl(${hue(name)} 55% 22%);color:hsl(${hue(name)} 90% 78%)` }, initials(name));

async function api(path, { method = 'GET', body, raw, headers = {}, blob = false } = {}) {
  const r = await fetch(apiUrl(path), {
    method,
    headers: { ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}), ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  if (r.status === 401 && state.token && !path.startsWith('/auth/')) {
    logout();
    throw new Error('Sua sessão terminou. Entre de novo.');
  }
  if (!r.ok) {
    let msg = `Erro ${r.status}`;
    try { msg = (await r.json()).error || msg; } catch {}
    throw new Error(msg);
  }
  if (blob) return r.blob();
  return r.status === 204 ? null : r.json();
}
/** Roda uma ação com o botão travado e mostra o erro, se houver. */
async function busy(btn, fn) {
  const old = [...btn.childNodes];
  btn.disabled = true;
  btn.replaceChildren(h('span', { class: 'spin' }), ' Aguarde...');
  try {
    return await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.replaceChildren(...old);
  }
}

// Áudios: busca com o login e guarda o endereço local.
const audioCache = new Map();
async function audioUrl(id) {
  if (!audioCache.has(id)) audioCache.set(id, URL.createObjectURL(await api(`/audio/${id}`, { blob: true })));
  return audioCache.get(id);
}
function player(gen, autoplay = false) {
  const audio = h('audio', { controls: true, preload: 'none' });
  const wrap = h('div', { class: 'player' }, audio,
    h('button', { class: 'btn sm', title: 'Baixar', onclick: async () => {
      const a = h('a', { href: await audioUrl(gen.id), download: `zayed-voz-${gen.id}.${gen.mime === 'audio/wav' ? 'wav' : gen.mime === 'audio/flac' ? 'flac' : 'mp3'}` });
      a.click();
    } }, '⬇ Baixar'));
  audioUrl(gen.id).then((u) => {
    audio.src = u;
    if (autoplay) audio.play().catch(() => {});
  }).catch((e) => toast(e.message, true));
  return wrap;
}
function modal(...content) {
  const bg = h('div', { class: 'modal-bg', onclick: (e) => e.target === bg && close() });
  const close = () => bg.remove();
  bg.append(h('div', { class: 'modal' }, ...content));
  document.body.append(bg);
  return close;
}

// ---------- sessão ----------
function logout() {
  state.token = '';
  state.user = null;
  localStorage.removeItem('zv_token');
  location.hash = '#/entrar';
  render();
}
async function refreshMe() {
  state.user = await api('/auth/me');
  const b = $('#bal');
  if (b) b.replaceWith(balanceBox());
  const m = $('#mbal');
  if (m) m.textContent = state.user.unlimited ? '∞' : `${fmt(state.user.tokens)} tk`;
}
const balanceBox = () => {
  const u = state.user;
  return h('div', { class: 'balance', id: 'bal' },
    h('div', { class: 'small muted' }, 'Saldo'),
    u.unlimited ? h('b', { class: 'grad' }, 'Ilimitado') : h('b', {}, `${fmt(u.tokens)} tokens`),
    h('div', { class: 'small muted' }, u.plan ? `Plano ${u.plan.name} até ${day(u.plan.until)}` : u.unlimited ? 'Dono da plataforma' : 'Sem plano'),
  );
};

// ---------- telas ----------
const NAV = [
  ['clonar', '🧬', 'Clonar voz'],
  ['instantanea', '⚡', 'Voz instantânea'],
  ['estudio', '🎙️', 'Texto para fala'],
  ['criar', '✨', 'Criar voz com IA'],
  ['vozes', '📚', 'Vozes'],
  ['historico', '🕘', 'Histórico'],
  ['planos', '💎', 'Planos e créditos'],
  ['conta', '⚙️', 'Minha conta'],
];
const VIEWS = {};

async function render() {
  const root = $('#root');
  const route = (location.hash.replace(/^#\/?/, '') || '').split('?')[0];
  if (!state.token) return root.replaceChildren(authView(route === 'criar-conta'));
  if (!state.user) {
    try {
      [state.user, state.config] = await Promise.all([api('/auth/me'), api('/config')]);
    } catch (e) {
      return root.replaceChildren(h('div', { class: 'empty' }, e.message));
    }
  }
  const page = VIEWS[route] ? route : 'clonar';
  if (page === 'admin' && !state.user.admin) return (location.hash = '#/estudio');
  const nav = [...NAV, ...(state.user.admin ? [['admin', '🛠️', 'Administração']] : [])];
  const side = h('aside', { class: 'side' },
    h('div', { class: 'logo' }, h('div', { class: 'mark' }, '〰'), h('span', {}, 'Zayed ', h('span', { class: 'grad' }, 'Voz'))),
    h('nav', { class: 'nav' }, nav.map(([id, ico, label]) => h('a', { href: `#/${id}`, class: id === page ? 'on' : '', onclick: () => side.classList.remove('open') }, h('span', { class: 'ico' }, ico), label))),
    h('div', { class: 'foot' }, balanceBox(), h('div', { class: 'small muted' }, state.user.email), h('button', { class: 'link small', onclick: logout }, 'Sair')),
  );
  const main = h('main', { class: 'main' }, h('div', { class: 'empty' }, 'Carregando...'));
  root.replaceChildren(
    h('div', { class: 'mobile-bar' }, h('button', { class: 'btn sm', onclick: () => side.classList.toggle('open') }, '☰'), h('b', {}, 'Zayed Voz'), h('span', { class: 'small', id: 'mbal' }, state.user.unlimited ? '∞' : `${fmt(state.user.tokens)} tk`)),
    h('div', { class: 'shell' }, side, main),
  );
  try {
    main.replaceChildren(await VIEWS[page](main));
  } catch (e) {
    main.replaceChildren(h('div', { class: 'empty' }, e.message));
  }
}
window.addEventListener('hashchange', () => { if (bar.el && !/^#\/(vozes|biblioteca)/.test(location.hash)) { bar.audio.pause(); bar.el.hidden = true; } render(); });

// ---------- entrar / criar conta ----------
function authView(signup) {
  const f = h('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', f);
    await busy(btn, async () => {
      const data = Object.fromEntries(new FormData(f));
      const r = await api(signup ? '/auth/register' : '/auth/login', { method: 'POST', body: data });
      state.token = r.token;
      localStorage.setItem('zv_token', r.token);
      state.user = null;
      location.hash = '#/instantanea';
      render();
    });
  } },
    h('h2', {}, signup ? 'Criar conta grátis' : 'Entrar'),
    h('p', { class: 'muted small' }, signup ? 'Ganhe tokens de boas-vindas para testar.' : 'Bem-vindo de volta.'),
    signup && h('div', {}, h('label', { class: 'f' }, 'Nome'), h('input', { class: 'input', name: 'name', required: true, autocomplete: 'name' })),
    h('div', {}, h('label', { class: 'f' }, 'E-mail'), h('input', { class: 'input', name: 'email', type: 'email', required: true, autocomplete: 'email' })),
    h('div', {}, h('label', { class: 'f' }, 'Senha'), h('input', { class: 'input', name: 'password', type: 'password', required: true, minlength: signup ? 8 : 1, autocomplete: signup ? 'new-password' : 'current-password' })),
    h('button', { class: 'btn primary big', type: 'submit', style: 'width:100%' }, signup ? 'Criar conta' : 'Entrar'),
    h('p', { class: 'small muted', style: 'text-align:center' }, signup ? 'Já tem conta? ' : 'Ainda não tem conta? ', h('a', { href: signup ? '#/entrar' : '#/criar-conta' }, signup ? 'Entrar' : 'Criar conta grátis')),
  );
  return h('div', { class: 'auth' },
    h('section', { class: 'hero' },
      h('div', { class: 'logo', style: 'padding:0 0 28px' }, h('div', { class: 'mark' }, '〰'), h('span', {}, 'Zayed ', h('span', { class: 'grad' }, 'Voz'))),
      h('h1', {}, 'Sua voz, ', h('span', { class: 'grad' }, 'clonada em segundos.')),
      h('p', { class: 'muted', style: 'font-size:1.1rem;max-width:520px' }, 'Envie 10 segundos de áudio e gere narrações, anúncios e vídeos com a sua própria voz, em mais de 20 idiomas.'),
      h('div', { class: 'feat' },
        h('div', {}, '🧬', h('span', {}, h('b', {}, 'Clonagem instantânea'), ' — sem treino e sem espera.')),
        h('div', {}, '🌎', h('span', {}, h('b', {}, '23 idiomas'), ' — a mesma voz falando português, inglês, espanhol e mais.')),
        h('div', {}, '🎚️', h('span', {}, h('b', {}, 'Controle total'), ' — emoção, ritmo, velocidade e tom.')),
        h('div', {}, '⬇️', h('span', {}, h('b', {}, 'MP3, WAV ou FLAC'), ' — pronto para editar e publicar.')),
      ),
    ),
    h('section', { class: 'box' }, h('div', { class: 'card', style: 'width:100%;max-width:420px' }, f)),
  );
}

// ---------- seletor de voz ----------
async function loadVoices(force = false) {
  if (force || !state.myVoices) [state.myVoices, state.library] = await Promise.all([api('/voices'), api('/library')]);
}
function voicePicker(onPick) {
  let tab = state.myVoices.length ? 'mine' : 'lib';
  let q = '';
  const list = h('div', { class: 'voice-list' });
  const tabs = h('div', { class: 'tabs' });
  const draw = () => {
    tabs.replaceChildren(
      h('button', { class: tab === 'mine' ? 'on' : '', onclick: () => { tab = 'mine'; draw(); } }, `Minhas (${state.myVoices.length})`),
      h('button', { class: tab === 'lib' ? 'on' : '', onclick: () => { tab = 'lib'; draw(); } }, `Biblioteca (${state.library.length})`),
    );
    const src = (tab === 'mine' ? state.myVoices : [...state.library].sort((a, b) => b.favorite - a.favorite))
      .filter((v) => !q || v.name.toLowerCase().includes(q) || v.description.toLowerCase().includes(q));
    list.replaceChildren(...(src.length ? src.map((v) => h('div', {
      class: `voice ${state.pick?.id === v.id ? 'sel' : ''}`,
      onclick: () => { state.pick = v; onPick(v); draw(); },
    }, avatar(v.name), h('div', { class: 'meta' }, h('b', {}, v.name, v.favorite ? ' ★' : ''), h('span', { class: 'small muted' }, v.description || langName(v.language)))))
      : [h('div', { class: 'empty small' }, tab === 'mine' ? h('span', {}, 'Você ainda não clonou nenhuma voz. ', h('a', { href: '#/clonar' }, 'Clonar agora')) : 'Nenhuma voz pronta ainda.')]));
  };
  draw();
  return h('div', {}, tabs, h('input', { class: 'input', placeholder: 'Buscar voz...', style: 'margin-bottom:10px', oninput: (e) => { q = e.target.value.toLowerCase(); draw(); } }), list);
}
const langName = (id) => state.config.languages.find((l) => l.id === id)?.name || id;

function slider(label, name, min, max, step, value, hint) {
  const out = h('output', {}, value);
  const input = h('input', { type: 'range', name, min, max, step, value, oninput: (e) => (out.value = e.target.value) });
  return h('div', {}, h('label', { class: 'f', title: hint }, label, hint ? h('span', { class: 'small' }, ` — ${hint}`) : ''), h('div', { class: 'range' }, input, out));
}

// ---------- estúdio: texto para fala ----------
VIEWS.estudio = async () => {
  api('/warm/motor', { method: 'POST' }).catch(() => {}); // já vai ligando a máquina do motor
  await loadVoices();
  const cfg = state.config;
  const draft = localStorage.getItem('zv_draft') || '';
  if (!state.pick) state.pick = state.myVoices[0] || state.library[0] || null;
  const text = h('textarea', { class: 'input', ...limitAttr(), placeholder: 'Digite ou cole o texto que a voz vai falar...' }, draft);
  const counter = h('span', { class: 'counter' });
  const out = h('div', { class: 'stack' });
  const chosen = h('div');
  const showChosen = () => chosen.replaceChildren(state.pick
    ? h('div', { class: 'voice sel', style: 'cursor:default' }, avatar(state.pick.name), h('div', { class: 'meta' }, h('b', {}, state.pick.name), h('span', { class: 'small muted' }, state.pick.public ? 'Biblioteca' : 'Minha voz')))
    : h('div', { class: 'notice' }, 'Escolha uma voz ao lado.'));
  const lang = h('select', { class: 'input', name: 'language' }, cfg.languages.map((l) => h('option', { value: l.id, selected: l.id === (state.pick?.language || 'pt') }, l.name)));
  const count = () => {
    const n = text.value.trim().length;
    counter.textContent = `${charCount(n)}${state.user.unlimited ? '' : ` · ${fmt(n)} tokens`}`;
    localStorage.setItem('zv_draft', text.value);
  };
  text.addEventListener('input', count);
  count();
  showChosen();
  const form = h('form', { class: 'card stack' });
  const go = h('button', { class: 'btn primary big', type: 'submit' }, '▶ Gerar áudio');
  form.append(
    chosen,
    h('div', {}, h('label', { class: 'f' }, 'Idioma da fala'), lang),
    slider('Expressividade', 'exaggeration', 0.25, 2, 0.05, 0.5, 'mais emoção'),
    slider('Fidelidade ao ritmo', 'cfg', 0, 1, 0.05, 0.5, 'menor = mais solto'),
    slider('Variação', 'temperature', 0.05, 1.5, 0.05, 0.6, 'mais natural x mais estável'),
    slider('Velocidade', 'speed', 0.5, 2, 0.05, 1),
    slider('Tom (semitons)', 'pitch', -6, 6, 1, 0),
    h('div', {}, h('label', { class: 'f' }, 'Formato'), h('select', { class: 'input', name: 'format' }, h('option', { value: 'mp3' }, 'MP3'), h('option', { value: 'wav' }, 'WAV'), h('option', { value: 'flac' }, 'FLAC'))),
  );
  form.addEventListener('submit', (e) => e.preventDefault());
  go.addEventListener('click', (e) => {
    e.preventDefault();
    if (!state.pick) return toast('Escolha uma voz.', true);
    busy(go, async () => {
      const data = Object.fromEntries(new FormData(form));
      const gen = await api('/tts', { method: 'POST', body: { ...data, voice_id: state.pick.id, text: text.value } });
      out.prepend(h('div', { class: 'card' }, h('div', { class: 'row between small muted' }, h('span', {}, `${gen.voice_name} · ${fmt(gen.chars)} caracteres`), h('span', {}, gen.tokens ? `-${fmt(gen.tokens)} tokens` : 'sem custo')), h('div', { style: 'margin-top:8px' }, player(gen, true))));
      refreshMe();
    });
  });
  return h('div', {},
    h('div', { class: 'top' }, h('div', {}, h('h1', {}, 'Texto para fala'), h('p', { class: 'muted' }, `Motor ${cfg.model}`)), !cfg.ready && h('span', { class: 'pill bad' }, 'Motor de voz desligado')),
    cfg.fake && h('div', { class: 'notice warn', style: 'margin-bottom:16px' }, 'Modo de teste: o motor de voz está simulado e gera apenas um tom. Configure o motor em Administração › Ajustes.'),
    h('div', { class: 'studio' },
      h('div', { class: 'stack' },
        h('div', { class: 'card stack' }, text, h('div', { class: 'row between' }, counter, h('div', { class: 'row' }, h('button', { class: 'btn sm', onclick: () => { text.value = ''; count(); } }, 'Limpar'), go))),
        out,
      ),
      h('div', { class: 'stack' }, form, h('div', { class: 'card' }, h('h3', {}, 'Vozes'), voicePicker(() => { showChosen(); lang.value = state.pick.language; }))),
    ),
  );
};

// ---------- clonar voz ----------
const SCRIPT_PRO = `PARTE 1
Oi! Tudo bem com você? Hoje eu vou ler este texto com calma, do meu jeito, para criar a minha voz digital.
Sabe aquele dia em que tudo dá certo? Pois é: acordei cedo, tomei um café bem quentinho e saí de casa animado. No caminho, encontrei um amigo que eu não via fazia anos. Que surpresa boa! A gente conversou sobre trabalho, família, futebol e até sobre a viagem que ele fez para o Nordeste.
Ele me contou que a praia era linda, a água era cristalina e a comida, maravilhosa. Será que um dia eu consigo ir também? Eu acho que sim. Basta planejar direitinho e guardar um pouco de dinheiro todo mês.
Agora, falando sério: quantas vezes você já deixou um sonho para depois? Às vezes, a gente espera o momento perfeito, mas ele nunca chega. Por isso, o segredo é começar, mesmo que seja devagar. Um passo de cada vez.
Vamos aos números: um, dois, três, quatro, cinco, seis, sete, oito, nove, dez. Hoje é dia vinte e cinco, são três e meia da tarde e a temperatura está em vinte e oito graus.

PARTE 2
Atenção! Esta é uma mensagem importante. A loja abre às oito horas e fecha às dezoito. Os produtos em promoção acabam rápido, então não perca tempo.
Deixa eu te contar uma história. Quando eu era criança, morava numa rua cheia de árvores, perto de uma padaria. Todo sábado de manhã, minha avó me dava algumas moedas para comprar pão francês. O cheiro do pão saindo do forno era a melhor parte do fim de semana! O padeiro, seu Joaquim, sempre dizia: "Bom dia, garoto! Vai levar o de sempre?" E eu respondia, todo orgulhoso: "Vou sim, seu Joaquim. Dez pãezinhos, por favor."
Hoje, quando eu passo por uma padaria, lembro daquele tempo. Engraçado como um cheiro consegue trazer tanta memória, não é?

PARTE 3
Agora imagine que você está apresentando um produto novo. Você respira fundo, olha para o público e diz: "Pessoal, isso aqui vai mudar a forma como vocês trabalham. É simples, é rápido e funciona de verdade."
Alguém levanta a mão e pergunta: "Mas quanto custa?" Você sorri e responde com calma: "Menos do que você imagina. E o primeiro mês é por nossa conta."
Às vezes a conversa é mais séria. Por exemplo: "Infelizmente, o voo das dezenove e quarenta foi cancelado. Pedimos desculpas pelo transtorno. Os passageiros devem procurar o balcão da companhia para remarcar a viagem."
E às vezes é pura alegria: "Parabéns! Você ganhou! Não acredito, que notícia incrível!"

PARTE 4
Vamos falar um pouco do dia a dia. De manhã, eu gosto de abrir a janela, sentir o vento e ouvir os passarinhos. Depois, arrumo a cama, tomo banho e preparo alguma coisa simples para comer: uma fruta, um pão com manteiga, um suco de laranja.
No trabalho, respondo mensagens, participo de reuniões e resolvo problemas. Tem dia que é tranquilo; tem dia que parece que tudo acontece ao mesmo tempo. Mas no fim, sempre dá certo.
À noite, gosto de cozinhar. Arroz, feijão, uma carne bem temperada e uma salada colorida. Simples, mas feito com carinho. E você, sabe cozinhar? Qual é a sua comida preferida?
Eu gosto de ouvir música, de assistir a filmes e de passar o domingo com quem eu amo. Quando dá, viajo para conhecer lugares novos: a serra, o interior, uma cidade pequena com uma praça bonita e uma igreja antiga.

PARTE 5
Para fechar, alguns recados rápidos. Reunião marcada para quinta-feira, às dez e quinze. O relatório precisa ser entregue até o dia trinta. O endereço é rua das Flores, número cento e vinte e três, apartamento quarenta e dois.
Obrigado a todos que participaram! Foi um ano difícil, mas a gente aprendeu muito, cresceu junto e chegou mais longe do que imaginava.

PARTE 6
Uma última história. Na semana passada, choveu tanto que a rua alagou. Eu estava voltando do mercado, com duas sacolas pesadas, quando o guarda-chuva virou ao contrário com o vento. Fiquei ensopado! Uma senhora que esperava no ponto de ônibus começou a rir, e eu ri junto. Ela me ofereceu um lugar embaixo da cobertura e ficamos conversando até a chuva passar.
Ela contou que tinha oitenta e dois anos, sete netos e uma horta no quintal com alface, tomate, cebolinha e manjericão. Disse que o segredo para viver bem é acordar cedo, caminhar todos os dias e nunca guardar mágoa de ninguém. Achei aquilo bonito demais.
Quando o sol voltou, ela se despediu e falou: "Vai com Deus, meu filho. E compra um guarda-chuva melhor!" Eu agradeci e fui para casa sorrindo, mesmo molhado da cabeça aos pés.
Às vezes, as melhores conversas acontecem quando a gente menos espera. Por isso, vale a pena prestar atenção nas pessoas ao redor.
Para terminar, quero agradecer pela paciência. Foi um prazer gravar este texto. Até a próxima, e um grande abraço!`;
const SCRIPT_PT = 'Olá! Estou gravando este áudio para criar a minha voz digital. Falo com calma, de forma natural, como se estivesse conversando com um amigo. Hoje o dia está bonito, e eu quero que a minha voz soe clara, expressiva e fiel ao meu jeito de falar. Um, dois, três, quatro, cinco: tudo certo por aqui!';

/** Gravar pelo navegador ou enviar um arquivo. Devolve { el, get() -> { file, fileName } }. */
function audioSource() {
  let file = null;
  let fileName = '';
  const status = h('div', { class: 'small muted' }, 'Nenhuma gravação ainda.');
  const preview = h('div');
  const setFile = (blob, name) => {
    file = blob;
    fileName = name;
    status.textContent = `${name} · ${(blob.size / 1024 / 1024).toFixed(1)} MB`;
    preview.replaceChildren(h('audio', { controls: true, src: URL.createObjectURL(blob), style: 'width:100%;margin-top:8px' }));
  };

  // envio de arquivo
  const picker = h('input', { type: 'file', accept: 'audio/*,video/*', hidden: true, onchange: (e) => e.target.files[0] && setFile(e.target.files[0], e.target.files[0].name) });
  const drop = h('div', { class: 'drop', onclick: () => picker.click() },
    h('div', { style: 'font-size:2rem' }, '📁'), h('b', {}, 'Clique ou arraste um áudio aqui'), h('div', { class: 'small muted' }, 'MP3, M4A, WAV ou vídeo · 10 s a 5 min · até 20 MB'), picker);
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) setFile(f, f.name); });

  // gravação pelo navegador
  const canvas = h('canvas', { class: 'wave', width: 600, height: 64 });
  const timer = h('b', {}, '0:00');
  const recBtn = h('button', { class: 'rec-btn', type: 'button', title: 'Gravar' }, h('span'));
  let rec = null;
  recBtn.addEventListener('click', async () => {
    if (rec) return rec.stop();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      return toast('Não consegui usar o microfone. Permita o acesso no navegador.', true);
    }
    const chunks = [];
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
    rec = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    ctx.createMediaStreamSource(stream).connect(an);
    an.fftSize = 1024;
    const data = new Uint8Array(an.fftSize);
    const g = canvas.getContext('2d');
    const t0 = Date.now();
    let raf;
    const draw = () => {
      an.getByteTimeDomainData(data);
      g.fillStyle = '#fafafe'; g.fillRect(0, 0, canvas.width, canvas.height);
      g.strokeStyle = '#7c5cff'; g.lineWidth = 2; g.beginPath();
      data.forEach((v, i) => { const x = (i / data.length) * canvas.width; const y = (v / 255) * canvas.height; i ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.stroke();
      const s = Math.floor((Date.now() - t0) / 1000);
      timer.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      if (s >= 300) rec.stop();
      raf = requestAnimationFrame(draw);
    };
    draw();
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      cancelAnimationFrame(raf);
      stream.getTracks().forEach((t) => t.stop());
      ctx.close();
      recBtn.classList.remove('on');
      const secs = (Date.now() - t0) / 1000;
      rec = null;
      if (secs < 10) return toast('Grave pelo menos 10 segundos.', true);
      const type = (mime || 'audio/webm').split(';')[0];
      setFile(new Blob(chunks, { type }), `gravacao.${type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm'}`);
    };
    rec.start(250);
    recBtn.classList.add('on');
  });
  const el = h('div', { class: 'stack' },
    h('div', { class: 'rec' }, recBtn, h('div', { style: 'flex:1' }, h('div', { class: 'row between small' }, h('span', { class: 'muted' }, 'Gravar agora'), timer), canvas)),
    h('details', {}, h('summary', { class: 'small', style: 'cursor:pointer;color:var(--brand2)' }, 'Texto sugerido para ler'), h('div', { class: 'script', style: 'margin-top:8px' }, SCRIPT_PT)),
    h('div', { class: 'small muted', style: 'text-align:center' }, '— ou —'),
    drop, status, preview,
  );
  return { el, get: () => ({ file, fileName }) };
}

// Junta várias amostras num WAV mono 24 kHz (o servidor recebe um arquivo só).
async function mergeSamples(files, maxSec = 290) {
  const ctx = new OfflineAudioContext(1, 1, 24000);
  const parts = [];
  let total = 0;
  for (const f of files) {
    let buf;
    try { buf = await ctx.decodeAudioData(await f.blob.arrayBuffer()); } catch { throw new Error(`Não consegui ler "${f.name}". Use MP3, M4A, WAV ou WEBM.`); }
    const n = Math.min(buf.length, Math.round((maxSec - total) * buf.sampleRate));
    if (n <= 0) break;
    const mono = new Float32Array(n);
    for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i] / buf.numberOfChannels; }
    // reamostra para 24 kHz
    const out = new Float32Array(Math.floor(n * 24000 / buf.sampleRate));
    for (let i = 0; i < out.length; i++) out[i] = mono[Math.min(n - 1, Math.floor(i * buf.sampleRate / 24000))];
    parts.push(out, new Float32Array(7200)); // 0,3 s entre amostras
    total += out.length / 24000 + 0.3;
  }
  const len = parts.reduce((a, p) => a + p.length, 0);
  const view = new DataView(new ArrayBuffer(44 + len * 2));
  const w = (o, t) => [...t].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); view.setUint32(4, 36 + len * 2, true); w(8, 'WAVEfmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true); view.setUint32(28, 48000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); w(36, 'data'); view.setUint32(40, len * 2, true);
  let o = 44;
  for (const p of parts) for (const v of p) { view.setInt16(o, Math.max(-1, Math.min(1, v)) * 32767, true); o += 2; }
  return { blob: new Blob([view], { type: 'audio/wav' }), seconds: total };
}

const toggle = (label, tip, checked = false) => {
  const input = h('input', { type: 'checkbox', checked });
  return { input, el: h('label', { class: 'switch' }, input, h('span', { class: 'knob' }), h('span', {}, label), tip && h('span', { class: 'tip', title: tip }, 'ⓘ')) };
};

VIEWS.clonar = async () => {
  api('/warm/motor', { method: 'POST' }).catch(() => {}); // já vai ligando a máquina do motor
  const cfg = state.config;
  const u = state.user;
  const pub = location.hash.includes('publica=1') && u.admin;
  const MAX = 10;
  const samples = [];
  const proOk = cfg.pro_ready && !pub;
  let mode = proOk ? 'pro' : 'rapida';
  const MIN_PRO = 120, IDEAL_PRO = 300; // segundos: mínimo e ideal para a clonagem profissional
  const totalSecs = () => samples.reduce((a, x) => a + (x.secs || 0), 0);
  const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

  // ----- lista de amostras -----
  const count = h('span', { class: 'muted' }, `0/${MAX}`);
  const meter = h('div', { class: 'meter' });
  const drawMeter = () => {
    if (mode !== 'pro') return meter.replaceChildren();
    const t = totalSecs();
    const pct = Math.min(100, (t / IDEAL_PRO) * 100);
    const msg = t < MIN_PRO ? `Faltam ${mmss(MIN_PRO - t)} para o mínimo (2 min).` : t < IDEAL_PRO ? `Já dá para treinar. Com mais ${mmss(IDEAL_PRO - t)} chega no ideal (5 min).` : 'Ótimo! Tempo ideal atingido.';
    meter.replaceChildren(h('div', { class: 'row between small' }, h('b', {}, `Total de fala: ${mmss(t)}`), h('span', { class: t < MIN_PRO ? 'muted' : 'okc' }, msg)),
      h('div', { class: 'meter-bar' }, h('i', { style: `width:${pct}%;background:${t < MIN_PRO ? '#f59e0b' : 'var(--ok)'}` }), h('b', { class: 'mk', style: `left:${(MIN_PRO / IDEAL_PRO) * 100}%` })));
  };
  const list = h('div', { class: 'samples' });
  const drawList = () => {
    drawMeter();
    count.textContent = `${samples.length}/${MAX}`;
    list.replaceChildren(...(samples.length ? samples.map((sm, i) => h('div', { class: 'sample' },
      h('span', { class: 'sample-ico' }, sm.rec ? '🎙️' : '🎵'),
      h('div', { class: 'sample-meta' }, h('b', {}, sm.name), h('span', { class: 'small muted' }, `${sm.secs ? mmss(sm.secs) + ' · ' : ''}${(sm.blob.size / 1024 / 1024).toFixed(1)} MB`)),
      h('audio', { controls: true, src: sm.url }),
      h('button', { class: 'icon-btn', title: 'Remover', onclick: () => { samples.splice(i, 1); drawList(); } }, '✕'),
    )) : [h('div', { class: 'tipbox' },
      h('span', { class: 'tip-ico' }, 'ⓘ'),
      h('div', {},
        h('p', {}, 'Envie uma gravação limpa, feita em lugar silencioso. Eco, várias pessoas falando, música ou ruído de fundo atrapalham a qualidade da clonagem.'),
        h('p', {}, 'A remoção de ruído ajuda em gravações com barulho, mas pode tirar um pouco dos detalhes da voz. Por isso, prefira escolher o trecho de melhor qualidade.')))]));
  };
  const add = (blob, name, rec = false, secs = 0) => {
    if (samples.length >= MAX) return toast(`No máximo ${MAX} amostras.`, true);
    const lim = mode === 'pro' ? 100 : 20;
    if (blob.size > lim * 1024 * 1024) return toast(`"${name}" passa de ${lim} MB.`, true);
    const sm = { blob, name, rec, secs, url: URL.createObjectURL(blob) };
    samples.push(sm);
    drawList();
    if (!secs) { // descobre a duração do arquivo
      const a = new Audio(); a.preload = 'metadata'; a.src = sm.url;
      a.onloadedmetadata = () => { if (isFinite(a.duration)) { sm.secs = a.duration; drawList(); } };
    }
  };

  // ----- cartão: enviar arquivo -----
  const picker = h('input', { type: 'file', accept: 'audio/*,video/*', multiple: true, hidden: true, onchange: (e) => { [...e.target.files].forEach((f) => add(f, f.name)); e.target.value = ''; } });
  const dropSub = h('span', { class: 'small muted' }, 'Até 20 MB cada');
  const drop = h('div', { class: 'big-card', onclick: () => picker.click() },
    h('div', { class: 'big-ico' }, '📥'), h('b', {}, 'Adicionar ou arrastar arquivo'), dropSub, picker);
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); [...e.dataTransfer.files].forEach((f) => add(f, f.name)); });

  // ----- cartão: gravar -----
  const recLabel = h('b', {}, 'Gravar áudio');
  const recSub = h('span', { class: 'small muted' }, '');
  const recIco = h('div', { class: 'big-ico' }, '🎙️');
  const canvas = h('canvas', { class: 'wave mini', width: 400, height: 48, hidden: true });
  let rec = null;
  const recCard = h('div', { class: 'big-card', onclick: async () => {
    if (rec) return rec.stop();
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); } catch { return toast('Não consegui usar o microfone. Permita o acesso no navegador.', true); }
    const chunks = [];
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
    rec = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    const ac = new AudioContext();
    const an = ac.createAnalyser();
    ac.createMediaStreamSource(stream).connect(an);
    an.fftSize = 1024;
    const data = new Uint8Array(an.fftSize);
    const g = canvas.getContext('2d');
    const t0 = Date.now();
    let raf;
    canvas.hidden = false;
    recCard.classList.add('recording');
    recIco.textContent = '⏹';
    const draw = () => {
      an.getByteTimeDomainData(data);
      g.clearRect(0, 0, canvas.width, canvas.height);
      g.strokeStyle = '#7c5cff'; g.lineWidth = 2; g.beginPath();
      data.forEach((v, i) => { const x = (i / data.length) * canvas.width; const y = (v / 255) * canvas.height; i ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.stroke();
      const sec = Math.floor((Date.now() - t0) / 1000);
      recLabel.textContent = `Gravando… ${mmss(sec)}`;
      recSub.textContent = 'Clique para parar';
      if (sec >= (mode === 'pro' ? 600 : 60)) rec.stop();
      raf = requestAnimationFrame(draw);
    };
    draw();
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      cancelAnimationFrame(raf);
      stream.getTracks().forEach((t) => t.stop());
      ac.close();
      canvas.hidden = true;
      recCard.classList.remove('recording');
      recIco.textContent = '🎙️'; recLabel.textContent = 'Gravar áudio'; setModeTexts();
      const secs = (Date.now() - t0) / 1000;
      rec = null;
      if (secs < 10) return toast('Grave pelo menos 10 segundos.', true);
      const type = (mime || 'audio/webm').split(';')[0];
      add(new Blob(chunks, { type }), `Gravação ${samples.filter((x) => x.rec).length + 1}`, true, secs);
    };
    rec.start(250);
  } }, recIco, recLabel, recSub, canvas);

  // ----- ajustes, prévia e envio -----
  const denoise = toggle('Remover ruído de fundo', 'Limpa chiado e barulho de fundo da gravação. Pode tirar um pouco dos detalhes da voz.');
  const name = h('input', { class: 'input', placeholder: 'Ex.: Minha voz, Locutor João...', maxlength: 60 });
  const lang = h('select', { class: 'input lang' }, cfg.languages.map((l) => h('option', { value: l.id }, l.name)));
  const SAMPLES = { pt: 'Olá! Que bom ter você por aqui. Escolha a voz que combina com você e vamos começar juntos essa jornada criativa com áudio.', en: "Hello, I'm delighted to assist you with our voice services. Choose a voice that resonates with you, and let's begin our creative audio journey together.", es: 'Hola, es un placer ayudarte con nuestros servicios de voz. Elige la voz que más te guste y empecemos juntos este viaje creativo.' };
  const previewMax = u.unlimited ? 0 : 300; // prévia grátis: 300 caracteres; o dono não tem limite
  const text = h('textarea', { class: 'preview-text', ...(previewMax ? { maxlength: previewMax } : {}) }, SAMPLES.pt);
  const chars = h('span', {}, '');
  const upd = () => (chars.textContent = previewMax ? `${text.value.length} / ${previewMax} caracteres` : `${fmt(text.value.length)} caracteres · sem limite`);
  text.addEventListener('input', upd); upd();
  lang.addEventListener('change', () => { if (Object.values(SAMPLES).includes(text.value)) { text.value = SAMPLES[lang.value] || SAMPLES.en; upd(); } });
  const consent = h('input', { type: 'checkbox' });
  const left = u.unlimited ? '∞' : `${Math.max(0, u.max_voices - u.voices)}/${u.max_voices}`;
  const result = h('div', { class: 'results' }, h('h3', { class: 'muted' }, 'Os resultados da voz gerada aparecem aqui'));
  const go = h('button', { class: 'btn primary gen-btn', type: 'button' }, '✦ Gerar');
  go.addEventListener('click', () => busy(go, async () => {
    if (!samples.length) throw new Error('Envie ou grave pelo menos uma amostra da voz.');
    if (!name.value.trim()) { name.focus(); throw new Error('Dê um nome para a voz.'); }
    if (!text.value.trim()) throw new Error('Escreva o texto da prévia.');
    if (!consent.checked) throw new Error('Confirme que você tem os direitos e a autorização para usar essas amostras.');
    const isPro = mode === 'pro';
    if (isPro && totalSecs() < MIN_PRO) throw new Error(`Para a clonagem profissional, grave ou envie pelo menos 2 minutos de fala (agora: ${mmss(totalSecs())}).`);
    if (isPro && !u.unlimited && u.tokens < cfg.clone_cost + cfg.pro_cost) throw new Error(`Saldo insuficiente: a clonagem profissional usa ${fmt(cfg.clone_cost + cfg.pro_cost)} tokens.`);
    let file = samples[0].blob, fileName = samples[0].name;
    if (samples.length > 1 || isPro || file.size > 20 * 1024 * 1024) { file = (await mergeSamples(samples)).blob; fileName = 'amostras.wav'; }
    const qs = new URLSearchParams({ name: name.value.trim(), language: lang.value, consent: '1', denoise: denoise.input.checked ? '1' : '0', filename: fileName, sample_text: text.value.trim(), ...(pub ? { public: '1' } : {}) });
    const r = await api(`/voices/clone?${qs}`, { method: 'POST', raw: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } });
    if (isPro) {
      go.replaceChildren(h('span', { class: 'spin' }), ' Enviando para o treino...');
      const full = (await mergeSamples(samples, 1800)).blob;
      try {
        await api(`/voices/${r.voice.id}/pro?${new URLSearchParams({ consent: '1', filename: 'amostras.wav' })}`, { method: 'POST', raw: full, headers: { 'Content-Type': 'audio/wav' } });
      } catch (e) {
        toast(`A voz foi criada, mas o treino não começou: ${e.message} Tente pelo menu ⋮ em Minhas vozes.`, true);
      }
    }
    await loadVoices(true);
    state.pick = r.voice;
    refreshMe();
    result.replaceChildren(h('div', { class: 'card stack' },
      h('div', { class: 'row' }, avatar(r.voice.name), h('div', {}, h('b', {}, r.voice.name), h('div', { class: 'small muted' }, `${langName(r.voice.language)} · ${r.voice.seconds}s de referência`))),
      r.sample ? player(r.sample, true) : h('p', { class: 'muted small' }, 'A prévia não pôde ser gerada agora, mas a voz foi salva.'),
      h('div', { class: 'row' },
        h('a', { class: 'btn primary', href: '#/estudio' }, 'Usar no texto para fala'),
        cfg.pro_ready && !pub && h('button', { class: 'btn', onclick: () => proDialog(r.voice, () => (location.hash = '#/vozes')) }, '⭐ Deixar mais fiel (profissional)'),
        h('a', { class: 'btn', href: '#/vozes' }, 'Minhas vozes')),
    ));
    toast(isPro ? `Voz "${r.voice.name}" criada! O treino profissional leva uns 10 minutos; enquanto isso, já dá para ouvir a prévia.` : `Voz "${r.voice.name}" pronta!`);
    state.justCloned = r.voice.id;
    location.hash = pub ? '#/vozes?aba=biblioteca' : '#/vozes?aba=minhas';
  }));

  const guide = h('details', { class: 'guide', open: true },
    h('summary', {}, '📖 Texto para ler em voz alta (uns 5 minutos; ao fim da Parte 3 você já passa do mínimo de 2 min)'),
    h('p', { class: 'small muted' }, 'Leia no seu jeito natural, como se estivesse conversando. Varie o tom nas perguntas e nas exclamações. Se errar, continue: não precisa recomeçar.'),
    h('div', { class: 'script' }, SCRIPT_PRO));
  const subtitle = h('p', { class: 'muted' });
  const costLine = h('span', {});
  const modeBtns = {};
  function setModeTexts() {
    const pro = mode === 'pro';
    subtitle.textContent = pub ? 'Esta voz fica disponível para todos os clientes.' : pro ? 'Grave de 2 a 5 minutos e o modelo é treinado só para esta voz: fica fiel ao timbre, ao sotaque e ao jeito de falar.' : 'Clone uma voz com apenas 10 segundos de áudio limpo. Pronta na hora.';
    recSub.textContent = pro ? 'Até 10 minutos por gravação' : '10 a 60 segundos';
    dropSub.textContent = pro ? 'Até 100 MB cada' : 'Até 20 MB cada';
    guide.hidden = !pro;
    if (!go.disabled) go.replaceChildren(pro ? '⭐ Clonar no modo profissional' : '✦ Gerar');
    costLine.textContent = u.unlimited || pub ? 'Sem custo' : pro ? `Custa ${fmt(cfg.clone_cost + cfg.pro_cost)} tokens` : `Clonar custa ${fmt(cfg.clone_cost)} tokens`;
    Object.entries(modeBtns).forEach(([k, b]) => b.classList.toggle('on', k === mode));
    drawMeter();
  }
  const modeCard = (id, ico, title, desc) => (modeBtns[id] = h('button', { class: 'mode', type: 'button', onclick: () => { mode = id; setModeTexts(); } }, h('span', { class: 'mode-ico' }, ico), h('span', {}, h('b', {}, title), h('span', { class: 'small muted' }, desc))));
  const modes = proOk ? h('div', { class: 'modes' },
    modeCard('pro', '⭐', 'Profissional (recomendado)', '2 a 5 min de áudio · a mais fiel · treino de ~10 min'),
    modeCard('rapida', '⚡', 'Rápida', '10 segundos de áudio · pronta na hora · menos fiel')) : null;
  setModeTexts();
  drawList();
  return h('div', { class: 'clone-page' },
    h('h1', { class: 'page-title' }, pub ? 'Nova voz da biblioteca' : 'Clonar voz'),
    subtitle,
    modes,
    h('h3', { class: 'sec' }, 'Envie a voz'),
    guide,
    h('div', { class: 'import' }, drop, h('span', { class: 'or' }, 'ou'), recCard),
    h('h3', { class: 'sec' }, 'Amostras enviadas ', count),
    meter,
    list,
    h('h3', { class: 'sec' }, 'Ajustes avançados ', h('span', { class: 'muted', style: 'font-weight:400' }, '(opcional)')),
    h('div', { class: 'stack' }, denoise.el),

    h('h3', { class: 'sec' }, 'Nome da voz'),
    name,
    h('h3', { class: 'sec' }, 'Texto para prévia'),
    lang,
    h('div', { class: 'preview-box' }, text, h('div', { class: 'row between small muted' }, chars, costLine)),
    h('label', { class: 'check consent' }, consent, h('span', {}, 'Confirmo que tenho todos os direitos e autorizações para enviar estas amostras de voz e gerar conteúdo com IA, que sigo os Termos de Uso e que não vou usar o conteúdo gerado para fins ilegais ou prejudiciais.')),
    h('div', { class: 'gen-row' }, h('span', { class: 'muted' }, `Vagas de voz restantes: ${pub ? '∞' : left}`), go),
    result,
  );
};


// ---------- voz instantânea: envia a voz, digita o texto, sai a fala na mesma voz ----------
VIEWS.instantanea = async () => {
  api('/warm/motor', { method: 'POST' }).catch(() => {}); // já vai ligando a máquina do motor
  const cfg = state.config;
  const src = audioSource();
  let temp = null; // voz temporária já enviada
  let sentFile = null; // arquivo que gerou essa voz
  const lang = h('select', { class: 'input' }, cfg.languages.map((l) => h('option', { value: l.id }, l.name)));
  const denoise = h('input', { type: 'checkbox', checked: true });
  const consent = h('input', { type: 'checkbox' });
  const text = h('textarea', { class: 'input', ...limitAttr(), style: 'min-height:180px', placeholder: 'Digite o que essa voz vai falar...' });
  const counter = h('span', { class: 'counter' });
  const count = () => (counter.textContent = `${charCount(text.value.trim().length)}${state.user.unlimited ? '' : ` · ${fmt(text.value.trim().length)} tokens`}`);
  text.addEventListener('input', count);
  count();
  const out = h('div', { class: 'stack' });
  const go = h('button', { class: 'btn primary big', type: 'button', style: 'width:100%' }, '⚡ Gerar com esta voz');

  go.addEventListener('click', () => {
    const { file, fileName } = src.get();
    if (!file) return toast('Grave ou envie o áudio com a voz.', true);
    if (!consent.checked) return toast('Confirme a autorização para usar essa voz.', true);
    if (!text.value.trim()) return toast('Digite o texto.', true);
    busy(go, async () => {
      if (!temp || sentFile !== file) {
        const qs = new URLSearchParams({ name: 'Voz instantânea', language: lang.value, consent: '1', temp: '1', denoise: denoise.checked ? '1' : '0', filename: fileName });
        temp = (await api(`/voices/clone?${qs}`, { method: 'POST', raw: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } })).voice;
        sentFile = file;
      }
      const gen = await api('/tts', { method: 'POST', body: { voice_id: temp.id, text: text.value, language: lang.value } });
      const voice = temp;
      const keep = h('button', { class: 'btn sm', onclick: async () => {
        const n = prompt('Nome para guardar esta voz em Minhas vozes:', 'Minha voz');
        if (!n) return;
        await busy(keep, async () => {
          const v = await api(`/voices/${voice.id}/keep`, { method: 'POST', body: { name: n } });
          temp = null; // a próxima geração com outro áudio cria outra voz temporária
          sentFile = null;
          state.myVoices = null;
          keep.replaceWith(h('span', { class: 'pill ok' }, `Salva como "${v.name}"`));
          refreshMe();
        });
      } }, `💾 Salvar esta voz${state.user.unlimited ? '' : ` (${fmt(cfg.clone_cost)} tokens)`}`);
      out.prepend(h('div', { class: 'card stack' },
        h('div', { class: 'row between small muted' }, h('span', {}, `${fmt(gen.chars)} caracteres`), h('span', {}, gen.tokens ? `-${fmt(gen.tokens)} tokens` : 'sem custo')),
        h('div', { class: 'txt small' }, gen.text.length > 160 ? gen.text.slice(0, 160) + '…' : gen.text),
        player(gen, true),
        h('div', { class: 'row' }, keep),
      ));
      refreshMe();
    });
  });

  return h('div', { class: 'stack' },
    h('div', { class: 'top' }, h('div', {}, h('h1', {}, 'Voz instantânea'), h('p', { class: 'muted' }, 'Envie um áudio com a voz, digite o texto e ouça na mesma voz. Paga só os caracteres.')),
      !cfg.ready && h('span', { class: 'pill bad' }, 'Motor de voz desligado')),
    cfg.fake && h('div', { class: 'notice warn' }, 'Modo de teste: o motor de voz está simulado e gera apenas um tom.'),
    h('div', { class: 'grid g2' },
      h('div', { class: 'card stack' },
        h('h3', {}, '1. A voz'),
        src.el,
        h('div', {}, h('label', { class: 'f' }, 'Idioma da fala'), lang),
        h('label', { class: 'check' }, denoise, h('span', {}, 'Limpar ruído de fundo')),
        h('label', { class: 'check' }, consent, h('span', {}, 'Declaro que esta voz é minha ou que tenho autorização expressa da pessoa, e que não vou usá-la para enganar ou se passar por alguém.')),
      ),
      h('div', { class: 'card stack' },
        h('h3', {}, '2. O texto'),
        text, counter, go,
        h('div', { class: 'notice small' }, 'A voz enviada fica guardada por 24 horas para você gerar outros textos. Para usar sempre, clique em "Salvar esta voz".'),
        out,
      ),
    ),
  );
};

// ---------- criar voz com IA ----------
VIEWS.criar = async () => {
  api('/warm/design', { method: 'POST' }).catch(() => {}); // já vai ligando a máquina de criação de voz
  const cfg = state.config;
  const opts = {
    gender: [['female', 'Feminina'], ['male', 'Masculina']],
    pitch: [['very low', 'Muito grave'], ['low', 'Grave'], ['moderate', 'Médio'], ['high', 'Agudo']],
    speed: [['slow', 'Devagar'], ['moderate', 'Normal'], ['fast', 'Rápido']],
    expr: [['calm', 'Calma'], ['natural', 'Natural'], ['lively', 'Animada']],
    quality: [['studio', 'Estúdio'], ['room', 'Ambiente'], ['phone', 'Telefone']],
  };
  const pick = { gender: 'female', pitch: 'moderate', speed: 'moderate', expr: 'natural', quality: 'studio' };
  const chips = (key, label) => {
    const row = h('div', { class: 'row' });
    const draw = () => row.replaceChildren(...opts[key].map(([v, l]) => h('button', { type: 'button', class: `btn sm ${pick[key] === v ? 'primary' : ''}`, onclick: () => { pick[key] = v; draw(); } }, l)));
    draw();
    return h('div', {}, h('label', { class: 'f' }, label), row);
  };
  const lang = h('select', { class: 'input' }, cfg.languages.map((l) => h('option', { value: l.id }, l.name)));
  const text = h('textarea', { class: 'input', style: 'min-height:90px', maxlength: 400 }, 'Olá! Esta é uma voz criada com inteligência artificial. Ela pode narrar vídeos, anúncios e histórias com naturalidade e clareza.');
  const extra = h('input', { class: 'input', maxlength: 200, placeholder: 'Ex.: warm and friendly, like a radio host (opcional, em inglês)' });
  const count = h('select', { class: 'input' }, h('option', { value: 1 }, '1 opção'), h('option', { value: 2 }, '2 opções'), h('option', { value: 3, selected: true }, '3 opções'));
  const out = h('div', { class: 'grid g3' });
  const go = h('button', { class: 'btn primary big', type: 'button', style: 'width:100%' }, '✨ Criar voz');
  go.addEventListener('click', () => busy(go, async () => {
    const r = await api('/voices/design', { method: 'POST', body: { ...pick, language: lang.value, text: text.value, extra: extra.value, count: Number(count.value) } });
    refreshMe();
    out.replaceChildren(...r.options.map(({ voice, sample }) => {
      const actions = h('div', { class: 'row' });
      const save = h('button', { class: 'btn sm primary', onclick: async () => {
        const n = prompt('Nome para esta voz:', 'Minha voz criada');
        if (!n) return;
        await busy(save, async () => {
          const v = await api(`/voices/${voice.id}/keep`, { method: 'POST', body: { name: n } });
          state.myVoices = null;
          actions.replaceChildren(h('span', { class: 'pill ok' }, `Salva como "${v.name}"`), h('button', { class: 'btn sm', onclick: () => { state.pick = v; location.hash = '#/estudio'; } }, 'Usar no estúdio'));
          refreshMe();
        });
      } }, `💾 Salvar${state.user.unlimited ? '' : ` (${fmt(cfg.clone_cost)} tokens)`}`);
      actions.append(save, h('button', { class: 'btn sm', onclick: () => { state.pick = { ...voice, public: false }; location.hash = '#/estudio'; } }, 'Testar outro texto'));
      return h('div', { class: 'card stack' }, h('div', { class: 'row' }, avatar(voice.name), h('div', {}, h('b', {}, voice.name), h('div', { class: 'small muted' }, voice.description.replace('Criada com IA: ', '')))), player(sample), actions);
    }));
    out.scrollIntoView({ behavior: 'smooth' });
  }));
  return h('div', { class: 'stack' },
    h('div', { class: 'top' }, h('div', {}, h('h1', {}, 'Criar voz com IA'), h('p', { class: 'muted' }, 'Descreva a voz e a IA cria uma voz nova, que não pertence a ninguém. Gostou? Salve e use como qualquer outra.')),
      h('span', { class: 'pill brand' }, state.user.unlimited ? 'Sem custo' : `${fmt(cfg.design_cost)} tokens por pedido`)),
    !cfg.design_ready && h('div', { class: 'notice warn' }, 'A criação de voz com IA ainda não foi ativada nesta plataforma.'),
    cfg.design_fake && h('div', { class: 'notice warn' }, 'Modo de teste: a criação de voz ainda não está ligada a um motor de verdade, então as vozes criadas aqui saem como um apito. Ela funciona depois de publicada num servidor com GPU.'),
    h('div', { class: 'grid g2' },
      h('div', { class: 'card stack' }, h('h3', {}, '1. Como é a voz'),
        chips('gender', 'Gênero'), chips('pitch', 'Tom'), chips('expr', 'Emoção'), chips('speed', 'Ritmo'), chips('quality', 'Qualidade da gravação'),
        h('div', {}, h('label', { class: 'f' }, 'Detalhes extras'), extra)),
      h('div', { class: 'card stack' }, h('h3', {}, '2. A amostra'),
        h('div', {}, h('label', { class: 'f' }, 'Idioma'), lang),
        h('div', {}, h('label', { class: 'f' }, 'Texto da amostra (mínimo 60 caracteres)'), text),
        h('div', {}, h('label', { class: 'f' }, 'Quantas opções criar'), count),
        go,
        h('div', { class: 'notice small' }, 'Cada pedido cria opções diferentes, mesmo com as mesmas escolhas. As opções não salvas somem em 24 horas.')),
    ),
    out,
  );
};

// ---------- minhas vozes ----------
function proBadge(v) {
  const i = v.pro_info || {};
  if (v.pro === 'treinando') {
    const etapa = { 'na fila': 'na fila', 'preparando o áudio': 'preparando o áudio', transcrevendo: 'transcrevendo', 'preparando o treino': 'preparando', treinando: `treinando ${i.progresso ?? 0}%`, 'medindo o resultado': 'medindo o resultado' }[i.etapa || i.status] || 'em treino';
    return h('div', {}, h('span', { class: 'pill warn' }, `⏳ Profissional: ${etapa}`), h('div', { class: 'small muted' }, 'Leva uns 10 minutos. Pode fechar a página.'));
  }
  if (v.pro === 'pronta') {
    const sim = i.semelhanca_depois != null ? ` · semelhança ${Math.round(i.semelhanca_antes * 100)}% → ${Math.round(i.semelhanca_depois * 100)}%` : '';
    return h('div', {}, h('span', { class: 'pill ok' }, '⭐ Voz profissional'), h('div', { class: 'small muted' }, `Treinada com ${i.minutos ?? '?'} min de áudio${sim}`));
  }
  if (v.pro === 'erro') return h('div', {}, h('span', { class: 'pill bad' }, 'Treino falhou'), h('div', { class: 'small muted' }, `${i.erro || 'Tente de novo.'} Os tokens foram devolvidos.`));
  return null;
}

function proDialog(v, redraw) {
  const cfg = state.config;
  const file = h('input', { type: 'file', class: 'input', accept: 'audio/*,video/*' });
  const ok = h('input', { type: 'checkbox' });
  const send = h('button', { class: 'btn primary big', type: 'button', style: 'width:100%' }, `Começar o treino${state.user.unlimited ? '' : ` (${fmt(cfg.pro_cost)} tokens)`}`);
  const close = modal(
    h('h2', {}, `Clonagem profissional: ${v.name}`),
    h('p', { class: 'muted' }, 'O modelo é treinado com minutos de áudio desta voz e fica bem mais fiel ao timbre, ao sotaque e ao jeito de falar do que a clonagem instantânea.'),
    h('div', { class: 'notice small' }, h('b', {}, 'Como deve ser o áudio: '), 'de 2 a 30 minutos (o ideal é uns 5), só esta voz, sem música e sem outras pessoas falando, no mesmo idioma da voz. Pode ser MP3, M4A, WAV ou vídeo, até 250 MB. Se tiver vários arquivos, junte num só.'),
    h('div', {}, h('label', { class: 'f' }, 'Arquivo de áudio'), file),
    h('label', { class: 'check' }, ok, h('span', {}, 'Declaro que esta voz é minha ou que tenho autorização expressa da pessoa, e que não vou usá-la para enganar, fraudar ou me passar por alguém.')),
    send,
    h('div', { class: 'small muted' }, 'O treino leva uns 10 minutos. Se der errado, os tokens voltam para o seu saldo.'),
  );
  send.addEventListener('click', () => busy(send, async () => {
    const f = file.files[0];
    if (!f) throw new Error('Escolha o arquivo de áudio.');
    if (f.size > 250 * 1024 * 1024) throw new Error('O arquivo passa de 250 MB.');
    if (!ok.checked) throw new Error('Marque a declaração de autorização.');
    const qs = new URLSearchParams({ consent: '1', filename: f.name });
    Object.assign(v, await api(`/voices/${v.id}/pro?${qs}`, { method: 'POST', raw: f, headers: { 'Content-Type': f.type || 'application/octet-stream' } }));
    close();
    toast('Treino iniciado. Você pode acompanhar aqui em Minhas vozes.');
    refreshMe();
    redraw();
  }));
}


// ---------- biblioteca ----------
// ---------- vozes: biblioteca, minhas vozes e salvas (uma tela só, com abas) ----------
const thumbStyle = (name) => { const a = hue(name); return `background:linear-gradient(135deg,hsl(${a} 80% 62%),hsl(${(a + 70) % 360} 75% 55%),hsl(${(a + 150) % 360} 70% 45%))`; };
const sampleCache = new Map();
async function downloadVoice(v) {
  try {
    const url = await sampleUrl(v);
    const type = (await (await fetch(url)).blob()).type;
    const ext = type.includes('wav') ? 'wav' : type.includes('flac') ? 'flac' : 'mp3';
    h('a', { href: url, download: `${v.name.replace(/[\\/:*?"<>|]+/g, '').trim() || 'voz'}.${ext}` }).click();
  } catch (e) { toast(e.message || 'Não consegui baixar a amostra.', true); }
}
async function sampleUrl(v) {
  if (!sampleCache.has(v.id)) sampleCache.set(v.id, URL.createObjectURL(await api(`/voices/${v.id}/sample`, { blob: true })));
  return sampleCache.get(v.id);
}

// Barra de reprodução fixa embaixo (como num player de música).
const bar = { el: null, audio: null, v: null, onchange: null };
function playerBar() {
  if (bar.el && document.body.contains(bar.el)) return bar;
  const audio = new Audio();
  const thumb = h('div', { class: 'pb-thumb' });
  const title = h('b', {});
  const tags = h('div', { class: 'row' });
  const play = h('button', { class: 'pb-play', title: 'Tocar / pausar', onclick: () => (audio.paused ? audio.play() : audio.pause()) }, '▶');
  const back = h('button', { class: 'pb-skip', title: 'Voltar 10 s', onclick: () => (audio.currentTime = Math.max(0, audio.currentTime - 10)) }, '↺10');
  const fwd = h('button', { class: 'pb-skip', title: 'Avançar 10 s', onclick: () => (audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10)) }, '10↻');
  const seek = h('input', { type: 'range', min: 0, max: 1000, value: 0, class: 'pb-seek', oninput: (e) => audio.duration && (audio.currentTime = (e.target.value / 1000) * audio.duration) });
  const cur = h('span', { class: 'small muted' }, '00:00');
  const tot = h('span', { class: 'small muted' }, '00:00');
  const mmss = (t) => `${String(Math.floor((t || 0) / 60)).padStart(2, '0')}:${String(Math.floor((t || 0) % 60)).padStart(2, '0')}`;
  const dl = h('button', { class: 'pb-dl', title: 'Baixar', onclick: () => bar.v && downloadVoice(bar.v) }, '⬇', h('span', {}, 'Baixar'));
  audio.addEventListener('timeupdate', () => { cur.textContent = mmss(audio.currentTime); tot.textContent = mmss(audio.duration); seek.value = audio.duration ? (audio.currentTime / audio.duration) * 1000 : 0; });
  const sync = () => { play.textContent = audio.paused ? '▶' : '❚❚'; bar.onchange?.(); };
  audio.addEventListener('play', sync); audio.addEventListener('pause', sync); audio.addEventListener('ended', sync);
  const el = h('div', { class: 'playbar', hidden: true },
    thumb, h('div', { class: 'pb-info' }, title, tags),
    h('div', { class: 'pb-ctrl' }, h('div', { class: 'row', style: 'justify-content:center;gap:18px' }, back, play, fwd), h('div', { class: 'pb-time' }, cur, seek, tot)),
    dl);
  document.body.append(el);
  Object.assign(bar, { el, audio, thumb, title, tags });
  return bar;
}
async function playVoice(v) {
  const b = playerBar();
  if (b.v?.id === v.id && b.audio.src) return b.audio.paused ? b.audio.play() : b.audio.pause();
  b.v = v;
  b.el.hidden = false;
  b.thumb.setAttribute('style', thumbStyle(v.name));
  b.title.textContent = v.name;
  b.tags.replaceChildren(...[h('span', { class: 'tag' }, langName(v.language)), v.pro === 'pronta' ? h('span', { class: 'tag' }, '⭐ Profissional') : null].filter(Boolean));
  try { b.audio.src = await sampleUrl(v); await b.audio.play(); } catch (e) { toast(e.message || 'Não consegui tocar a amostra.', true); }
}

VIEWS.vozes = async () => {
  const u = state.user;
  const tab = new URLSearchParams(location.hash.split('?')[1] || '').get('aba') || (location.hash.startsWith('#/biblioteca') ? 'biblioteca' : 'minhas');
  await loadVoices(true);
  if (!state.library) state.library = [];
  let q = '';
  let menuClose = null;
  const list = h('div', { class: 'vlist' });

  const menu = (v, anchor, redraw) => {
    menuClose?.();
    const items = [];
    if (v.public) {
      if (u.admin) items.push(['Tirar da biblioteca', async () => { if (!confirm(`Tirar "${v.name}" da biblioteca de todos os clientes?`)) return; await api(`/voices/${v.id}`, { method: 'DELETE' }); state.library = state.library.filter((x) => x.id !== v.id); }, true]);
    } else {
      if (state.config.pro_ready && v.pro !== 'treinando') items.push([v.pro === 'pronta' ? '⭐ Treinar de novo' : '⭐ Clonagem profissional', async () => proDialog(v, redraw)]);
      items.push(['Renomear', async () => { const n = prompt('Novo nome da voz:', v.name); if (n) Object.assign(v, await api(`/voices/${v.id}`, { method: 'PATCH', body: { name: n } })); }]);
      items.push(['Apagar', async () => {
        // Some da lista na hora, mas só apaga de verdade se não desfizer em 8 segundos.
        const pos = state.myVoices.indexOf(v);
        const wasPick = state.pick?.id === v.id;
        state.myVoices = state.myVoices.filter((x) => x.id !== v.id);
        if (wasPick) state.pick = null;
        undoToast(`Voz "${v.name}" apagada.`, {
          onUndo: () => { state.myVoices.splice(Math.max(0, pos), 0, v); if (wasPick) state.pick = v; if (document.body.contains(list)) redraw(); },
          onCommit: () => api(`/voices/${v.id}`, { method: 'DELETE' }).then(refreshMe).catch((e) => toast(e.message, true)),
        });
      }, true]);
    }
    if (!items.length) return;
    const r = anchor.getBoundingClientRect();
    const m = h('div', { class: 'pop', style: `top:${r.bottom + 4}px;left:${r.right - 200}px` }, items.map(([label, fn, danger]) => h('button', { class: danger ? 'danger' : '', onclick: async () => { close(); try { await fn(); redraw(); } catch (e) { toast(e.message, true); } } }, label)));
    const close = () => { m.remove(); document.removeEventListener('click', out, true); menuClose = null; };
    const out = (e) => !m.contains(e.target) && close();
    document.body.append(m);
    setTimeout(() => document.addEventListener('click', out, true));
    menuClose = close;
  };

  const row = (v, redraw) => {
    const playing = bar.v?.id === v.id && bar.audio && !bar.audio.paused;
    const sel = state.pick?.id === v.id;
    const desc = v.description || (v.public ? '' : `Clonada em ${when(v.created_at)} · ${v.seconds}s de referência`);
    return h('div', { class: `vrow${sel ? ' sel' : ''}` },
      h('button', { class: 'vthumb', style: thumbStyle(v.name), title: 'Ouvir', onclick: () => playVoice(v) }, playing ? '❚❚' : '▶'),
      h('div', { class: 'vinfo' },
        h('div', { class: 'vname' }, v.name),
        desc && h('div', { class: 'vdesc' }, desc),
        !v.public && proBadge(v)),
      h('div', { class: 'vtags' }, h('span', { class: 'tag' }, langName(v.language)), v.public ? h('span', { class: 'tag' }, 'Biblioteca') : h('span', { class: 'tag' }, v.pro === 'pronta' ? 'Profissional' : 'Clonada')),
      sel ? h('button', { class: 'btn use on', onclick: () => (location.hash = '#/estudio') }, 'Selecionada')
        : h('button', { class: 'btn use', onclick: () => { state.pick = v; location.hash = '#/estudio'; } }, '⟳ Usar'),
      v.public ? h('button', { class: `icon-btn bm${v.favorite ? ' on' : ''}`, title: v.favorite ? 'Tirar das salvas' : 'Salvar', onclick: async () => { try { v.favorite = (await api(`/library/${v.id}/favorite`, { method: 'POST' })).favorite; redraw(); } catch (e) { toast(e.message, true); } } }, v.favorite ? '🔖' : '🏷')
        : h('span', { class: 'icon-btn ghost' }),
      h('button', { class: 'icon-btn dl', title: 'Baixar amostra da voz', onclick: () => downloadVoice(v) }, '⬇'),
      h('button', { class: 'icon-btn', title: 'Mais opções', onclick: (e) => menu(v, e.currentTarget, redraw) }, '⋮'),
    );
  };

  const draw = () => {
    const src = tab === 'biblioteca' ? state.library : tab === 'salvas' ? state.library.filter((v) => v.favorite) : state.myVoices;
    const items = src.filter((v) => !q || `${v.name} ${v.description || ''} ${langName(v.language)}`.toLowerCase().includes(q));
    const empty = tab === 'minhas' ? h('div', {}, 'Nenhuma voz clonada ainda. ', h('a', { href: '#/clonar' }, 'Clonar a primeira'))
      : tab === 'salvas' ? 'Nenhuma voz salva. Toque no marcador de uma voz da biblioteca para guardá-la aqui.'
      : u.admin ? 'A biblioteca está vazia. Adicione vozes prontas para os clientes (gravações suas ou de locutores que autorizaram).' : 'Nenhuma voz pronta ainda.';
    list.replaceChildren(...(items.length ? items.map((v) => row(v, draw)) : [h('div', { class: 'empty' }, q ? 'Nenhuma voz encontrada.' : empty)]));
  };
  bar.onchange = () => document.body.contains(list) && draw();
  draw();
  if (state.justCloned) { // acabou de clonar: já toca a prévia da voz nova
    const v = [...state.myVoices, ...state.library].find((x) => x.id === state.justCloned);
    state.justCloned = null;
    if (v) setTimeout(() => playVoice(v), 300);
  }

  // Acompanha os treinos profissionais em andamento enquanto a tela estiver aberta.
  const here = location.hash;
  const poll = async () => {
    if (location.hash !== here) return;
    const going = state.myVoices.filter((v) => v.pro === 'treinando');
    for (const v of going) { try { Object.assign(v, await api(`/voices/${v.id}/pro`)); } catch {} }
    if (going.length) { draw(); refreshMe(); }
    setTimeout(poll, going.length ? 20000 : 60000);
  };
  setTimeout(poll, 3000);

  const search = h('input', { class: 'vsearch', placeholder: tab === 'minhas' ? 'Buscar nas minhas vozes' : 'Buscar vozes da biblioteca', oninput: (e) => { q = e.target.value.toLowerCase(); draw(); } });
  const chip = (t) => h('button', { class: 'chip', onclick: () => { search.value = t; q = t.toLowerCase(); draw(); } }, t);
  const tabBtn = (id, label) => h('a', { class: `vtab${tab === id ? ' on' : ''}`, href: `#/vozes?aba=${id}` }, label);
  const slots = u.unlimited ? 'ilimitadas' : `${Math.max(0, u.max_voices - u.voices)}/${u.max_voices}`;

  return h('div', { class: 'voices-page' },
    h('div', { class: 'hero-cards' },
      h('a', { class: 'hero-card', href: '#/criar' }, h('div', { class: 'hc-art bars' }, ...[18, 30, 44, 60, 40, 70, 34, 52, 26, 14].map((x) => h('i', { style: `height:${x}%` }))), h('b', {}, 'Criar voz com IA ', h('span', { class: 'new' }, 'Novo')), h('span', { class: 'hc-go' }, '→')),
      h('a', { class: 'hero-card', href: '#/clonar' }, h('div', { class: 'hc-art orb' }), h('b', {}, 'Clonar voz'), h('span', { class: 'hc-go' }, '→')),
    ),
    h('div', { class: 'vhead' },
      h('div', { class: 'vtabs' }, tabBtn('biblioteca', 'Biblioteca'), tabBtn('minhas', 'Minhas vozes'), tabBtn('salvas', 'Vozes salvas')),
      h('span', { class: 'muted' }, `Vagas de voz restantes: ${slots}`)),
    h('div', { class: 'vtools' }, h('div', { class: 'vsearch-wrap' }, h('span', { class: 'muted' }, '⌕'), search),
      u.admin && tab === 'biblioteca' && h('a', { class: 'btn', href: '#/clonar?publica=1' }, '+ Voz da biblioteca')),
    h('div', { class: 'row small', style: 'margin:12px 0 18px' }, h('span', { class: 'muted' }, 'Experimente:'), chip('Português'), chip('Inglês'), chip('Profissional')),
    list,
    h('div', { style: 'height:110px' }),
  );
};
VIEWS.biblioteca = VIEWS.vozes;

// ---------- histórico ----------
VIEWS.historico = async () => {
  let page = 1;
  let q = '';
  const list = h('div', { class: 'card' });
  const pager = h('div', { class: 'row', style: 'justify-content:center;margin-top:14px' });
  const load = async () => {
    const r = await api(`/history?page=${page}&q=${encodeURIComponent(q)}`);
    list.replaceChildren(...(r.items.length ? r.items.map((g) => {
      const slot = h('div');
      return h('div', { class: 'gen' },
        h('div', { class: 'row between small muted' }, h('span', {}, h('b', { style: 'color:var(--text)' }, g.voice_name), ` · ${when(g.created_at)} · ${fmt(g.chars)} caracteres`, g.kind === 'preview' ? ' · amostra' : ''), h('span', {}, g.tokens ? `${fmt(g.tokens)} tokens` : '')),
        h('div', { class: 'txt' }, g.text),
        slot,
        h('div', { class: 'row' },
          h('button', { class: 'btn sm', onclick: (e) => { slot.replaceChildren(player(g, true)); e.target.remove(); } }, '▶ Ouvir'),
          h('button', { class: 'btn sm', onclick: () => { localStorage.setItem('zv_draft', g.text); location.hash = '#/estudio'; } }, 'Reusar texto'),
          h('button', { class: 'btn sm danger', onclick: async () => { if (!confirm('Apagar este áudio?')) return; try { await api(`/history/${g.id}`, { method: 'DELETE' }); load(); } catch (e) { toast(e.message, true); } } }, 'Apagar'),
        ),
      );
    }) : [h('div', { class: 'empty' }, 'Nenhum áudio ainda.')]));
    pager.replaceChildren(
      h('button', { class: 'btn sm', disabled: page <= 1, onclick: () => { page--; load(); } }, '‹ Anterior'),
      h('span', { class: 'small muted' }, `Página ${r.page} de ${r.pages} · ${fmt(r.total)} áudios`),
      h('button', { class: 'btn sm', disabled: page >= r.pages, onclick: () => { page++; load(); } }, 'Próxima ›'),
    );
  };
  await load();
  let t;
  return h('div', {},
    h('div', { class: 'top' }, h('h1', {}, 'Histórico'), h('input', { class: 'input', placeholder: 'Buscar no texto ou voz...', style: 'width:260px', oninput: (e) => { clearTimeout(t); t = setTimeout(() => { q = e.target.value; page = 1; load(); }, 300); } })),
    list, pager,
  );
};

// ---------- planos e créditos ----------
function checkout(kind, item) {
  const f = h('form', { class: 'stack' },
    h('h2', {}, kind === 'plan' ? `Plano ${item.name}` : item.name),
    h('p', { class: 'muted' }, `${item.price} · ${fmt(item.tokens)} tokens${kind === 'plan' ? ` · ${item.max_voices} vozes · 30 dias` : ''}`),
    h('div', {}, h('label', { class: 'f' }, 'Nome completo de quem paga'), h('input', { class: 'input', name: 'name', required: true, value: state.user.name })),
    h('div', {}, h('label', { class: 'f' }, 'CPF ou CNPJ'), h('input', { class: 'input', name: 'doc', required: true, inputmode: 'numeric' })),
    h('div', {}, h('label', { class: 'f' }, 'E-mail'), h('input', { class: 'input', name: 'email', type: 'email', required: true, value: state.user.email })),
    h('button', { class: 'btn primary big', type: 'submit' }, 'Gerar Pix'),
  );
  const close = modal(f);
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    busy($('button[type=submit]', f), async () => {
      const pay = await api('/billing/checkout', { method: 'POST', body: { kind, item_id: item.id, ...Object.fromEntries(new FormData(f)) } });
      close();
      showPix(pay);
    });
  });
}
function showPix(pay) {
  const st = h('span', { class: 'pill warn' }, 'Aguardando pagamento');
  const close = modal(
    h('h2', {}, 'Pague com Pix'),
    h('p', { class: 'muted' }, `${pay.description} · ${pay.amount}`),
    pay.pix_qr ? h('img', { class: 'qr', src: pay.pix_qr, alt: 'QR Code Pix' }) : null,
    h('label', { class: 'f' }, 'Pix copia e cola'),
    h('div', { class: 'pix-code' }, pay.pix_code),
    h('div', { class: 'row', style: 'margin-top:12px' },
      h('button', { class: 'btn primary', onclick: () => navigator.clipboard.writeText(pay.pix_code).then(() => toast('Código copiado!')) }, 'Copiar código'),
      pay.fake && h('button', { class: 'btn', onclick: () => api(`/billing/payments/${pay.id}/fake-pay`, { method: 'POST' }).catch((e) => toast(e.message, true)) }, 'Simular pagamento (teste)'),
    ),
    h('div', { class: 'row', style: 'margin-top:14px' }, st, h('span', { class: 'small muted' }, 'A liberação é automática assim que o Pix cair.')),
  );
  const iv = setInterval(async () => {
    if (!document.body.contains(st)) return clearInterval(iv);
    try {
      const p = await api(`/billing/payments/${pay.id}`);
      if (p.status === 'paid') {
        clearInterval(iv);
        close();
        toast('Pagamento confirmado! Tokens liberados. 🎉');
        await refreshMe();
        render();
      } else if (p.status !== 'pending') {
        clearInterval(iv);
        st.className = 'pill bad';
        st.textContent = p.status === 'expired' ? 'Pix expirado' : 'Pagamento não aprovado';
      }
    } catch {}
  }, 4000);
}

// Cupom: com um código válido, a pessoa escolhe quantos tokens quer e não paga nada.
function couponForm() {
  const f = h('form', { class: 'card stack', style: 'max-width:520px' },
    h('h3', {}, '🎟️ Tenho um cupom'),
    h('p', { class: 'muted small' }, 'Digite o código do cupom e quantos tokens você quer. Com cupom não há pagamento.'),
    h('div', { class: 'grid g2' },
      h('div', {}, h('label', { class: 'f', for: 'cpCode' }, 'Código do cupom'), h('input', { class: 'input', id: 'cpCode', name: 'code', required: true, autocomplete: 'off', style: 'text-transform:uppercase' })),
      h('div', {}, h('label', { class: 'f', for: 'cpTokens' }, 'Quantos tokens'), h('input', { class: 'input', id: 'cpTokens', name: 'tokens', type: 'number', min: 1, max: 100000000, step: 1, value: 100000, required: true }))),
    h('button', { class: 'btn primary', type: 'submit' }, 'Pegar tokens'),
  );
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(f));
    busy($('button[type=submit]', f), async () => {
      const s = await api('/billing/coupon', { method: 'POST', body: { code: d.code, tokens: Number(d.tokens) } });
      toast(`Pronto! ${fmt(Number(d.tokens))} tokens adicionados. Saldo: ${fmt(s.tokens)}.`);
      await refreshMe();
      render();
    });
  });
  return f;
}

VIEWS.planos = async () => {
  const [b, led, pays] = await Promise.all([api('/billing'), api('/billing/ledger'), api('/billing/payments')]);
  const s = b.state;
  const buy = (kind, item) => (b.pay_ready ? checkout(kind, item) : toast('Os pagamentos ainda não foram ativados. Fale com o suporte.', true));
  return h('div', { class: 'stack' },
    h('div', { class: 'top' }, h('div', {}, h('h1', {}, 'Planos e créditos'), h('p', { class: 'muted' }, '1 token = 1 caractere de áudio gerado. Clonar uma voz custa ', fmt(state.config.clone_cost), ' tokens.'))),
    h('div', { class: 'grid g4' },
      h('div', { class: 'card stat' }, h('span', { class: 'small muted' }, 'Saldo'), h('b', {}, s.unlimited ? '∞' : fmt(s.tokens)), h('span', { class: 'small muted' }, 'tokens')),
      h('div', { class: 'card stat' }, h('span', { class: 'small muted' }, 'Plano'), h('b', {}, s.plan?.name || '—'), h('span', { class: 'small muted' }, s.plan ? `até ${when(s.plan.until)}` : 'sem plano')),
      h('div', { class: 'card stat' }, h('span', { class: 'small muted' }, 'Vozes próprias'), h('b', {}, `${s.voices}/${s.unlimited ? '∞' : s.max_voices}`), h('span', { class: 'small muted' }, 'usadas')),
    ),
    h('h2', {}, 'Planos mensais'),
    h('div', { class: 'grid g4' }, b.plans.map((p, i) => h('div', { class: `card plan ${i === 1 ? 'hl' : ''}` },
      i === 1 && h('span', { class: 'pill brand tag' }, 'Mais escolhido'),
      h('h3', {}, p.name), h('div', { class: 'price' }, p.price, h('span', { class: 'small muted' }, ' /mês')),
      h('ul', {}, h('li', {}, `${fmt(p.tokens)} tokens por mês`), h('li', {}, `≈ ${fmt(Math.round(p.tokens / 8300) * 10)} minutos de áudio`), h('li', {}, `${p.max_voices} vozes clonadas`), h('li', {}, 'Todos os 23 idiomas'), h('li', {}, 'Download MP3, WAV e FLAC')),
      h('button', { class: `btn ${i === 1 ? 'primary' : ''}`, onclick: () => buy('plan', p) }, s.plan?.id === p.id ? 'Renovar' : 'Assinar'),
    ))),
    h('h2', {}, 'Pacotes de tokens avulsos'),
    h('div', { class: 'grid g3' }, b.packs.map((p) => h('div', { class: 'card plan' }, h('h3', {}, p.name), h('div', { class: 'price' }, p.price), h('p', { class: 'muted small' }, `${fmt(p.tokens)} tokens · não expiram`), h('button', { class: 'btn', onclick: () => buy('pack', p) }, 'Comprar')))),
    couponForm(),
    h('div', { class: 'grid g2' },
      h('div', { class: 'card' }, h('h3', {}, 'Extrato'), led.length ? h('table', {}, h('tbody', {}, led.slice(0, 30).map((l) => h('tr', {}, h('td', { class: 'small muted' }, when(l.created_at)), h('td', {}, l.note), h('td', { style: `text-align:right;color:${l.delta > 0 ? 'var(--ok)' : 'var(--muted)'}` }, `${l.delta > 0 ? '+' : ''}${fmt(l.delta)}`))))) : h('p', { class: 'muted' }, 'Sem movimentos.')),
      h('div', { class: 'card' }, h('h3', {}, 'Pagamentos'), pays.length ? h('table', {}, h('tbody', {}, pays.map((p) => h('tr', {}, h('td', { class: 'small muted' }, when(p.created_at)), h('td', {}, p.description), h('td', {}, p.amount),
        h('td', {}, p.status === 'pending' ? h('button', { class: 'btn sm', onclick: () => showPix(p) }, 'Ver Pix') : h('span', { class: `pill ${p.status === 'paid' ? 'ok' : 'bad'}` }, { paid: 'Pago', expired: 'Expirado', failed: 'Recusado' }[p.status] || p.status)))))) : h('p', { class: 'muted' }, 'Nenhum pagamento.')),
    ),
  );
};

// ---------- conta ----------
VIEWS.conta = async () => {
  const f = h('form', { class: 'card stack', style: 'max-width:420px' },
    h('h3', {}, 'Trocar senha'),
    h('div', {}, h('label', { class: 'f' }, 'Senha atual'), h('input', { class: 'input', type: 'password', name: 'current', required: true, autocomplete: 'current-password' })),
    h('div', {}, h('label', { class: 'f' }, 'Nova senha'), h('input', { class: 'input', type: 'password', name: 'password', required: true, minlength: 8, autocomplete: 'new-password' })),
    h('button', { class: 'btn primary', type: 'submit' }, 'Salvar'),
  );
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    busy($('button', f), async () => { await api('/auth/password', { method: 'PUT', body: Object.fromEntries(new FormData(f)) }); f.reset(); toast('Senha trocada.'); });
  });
  // Chave de API: para ligar outro sistema (como o Zayed AI) a esta conta.
  const k = await api('/auth/api-key');
  const out = h('div', { class: 'muted' }, k.has ? `Chave atual: ${k.hint}` : 'Nenhuma chave criada.');
  const gerar = h('button', { class: 'btn', type: 'button' }, k.has ? 'Gerar chave nova' : 'Gerar chave');
  gerar.addEventListener('click', () => {
    if (k.has && !window.confirm('A chave atual para de funcionar. O sistema ligado a ela precisa receber a chave nova. Continuar?')) return;
    busy(gerar, async () => {
      const r = await api('/auth/api-key', { method: 'POST' });
      k.has = true;
      gerar.textContent = 'Gerar chave nova';
      const campo = h('input', { class: 'input', readonly: true, value: r.key, style: 'font-family:monospace' });
      out.replaceChildren(h('div', {}, 'Copie agora: ela não aparece de novo.'), campo);
      campo.select();
    });
  });
  const chave = h('div', { class: 'card stack', style: 'max-width:420px' }, h('h3', {}, 'Chave de API'),
    h('div', { class: 'muted' }, 'Liga outro sistema, como o Zayed AI, a esta conta. Os áudios gerados por ele saem do saldo desta conta.'), out, gerar);
  return h('div', { class: 'stack' }, h('h1', {}, 'Minha conta'), h('div', { class: 'card' }, h('b', {}, state.user.name), h('div', { class: 'muted' }, state.user.email)), chave, f);
};

// ---------- administração ----------
VIEWS.admin = async () => {
  let tab = 'geral';
  const body = h('div');
  const tabs = h('div', { class: 'tabs' });
  const T = { geral: 'Visão geral', clientes: 'Clientes', catalogo: 'Planos e pacotes', cupons: 'Cupons', ajustes: 'Ajustes' };
  const draw = async () => {
    tabs.replaceChildren(...Object.entries(T).filter(([k]) => state.user.owner || ['geral', 'clientes'].includes(k)).map(([k, l]) => h('button', { class: tab === k ? 'on' : '', onclick: () => { tab = k; draw(); } }, l)));
    body.replaceChildren(h('div', { class: 'empty' }, 'Carregando...'));
    try { body.replaceChildren(await ADMIN[tab]()); } catch (e) { body.replaceChildren(h('div', { class: 'empty' }, e.message)); }
  };
  draw();
  return h('div', {}, h('h1', {}, 'Administração'), tabs, body);
};
const reaisC = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const ADMIN = {
  async geral() {
    const o = await api('/admin/overview');
    const e = o.engine;
    return h('div', { class: 'stack' },
      h('div', { class: `notice ${e.ok ? '' : 'warn'}` }, e.ok ? `Motor de voz ligado${e.fake ? ' (simulado)' : ''} · ${e.device || ''}${e.gpu ? ` · ${e.gpu} (${e.vram_gb} GB)` : ''}` : `Motor de voz fora do ar: ${e.error}`),
      !o.pay_ready && h('div', { class: 'notice warn' }, 'Pagamentos desligados: cole o Access Token do Mercado Pago em Ajustes.'),
      o.pay_fake && h('div', { class: 'notice warn' }, 'Pagamentos em modo de teste (Pix simulado).'),
      h('div', { class: 'grid g4' },
        [['Faturamento do mês', reaisC(o.revenue_month_cents)], ['Vendas no mês', fmt(o.sales_month)], ['Lucro estimado', reaisC(o.revenue_month_cents - o.server_month_cost * 100)], ['Clientes', `${fmt(o.users)} (+${fmt(o.users_month)})`],
          ['Vozes clonadas', fmt(o.voices)], ['Vozes da biblioteca', fmt(o.public_voices)], ['Caracteres no mês', fmt(o.chars_month)], ['Clonagens no mês', fmt(o.clones_month)]]
          .map(([l, v]) => h('div', { class: 'card stat' }, h('span', { class: 'small muted' }, l), h('b', {}, v)))),
      h('div', { class: 'card' }, h('h3', {}, 'Faturamento por mês'), o.months.length ? h('table', {}, h('tbody', {}, o.months.map((m) => h('tr', {}, h('td', {}, m.month), h('td', {}, `${m.n} vendas`), h('td', {}, reaisC(m.cents)))))) : h('p', { class: 'muted' }, 'Nenhuma venda ainda.')),
    );
  },
  async clientes() {
    const [users, cat] = await Promise.all([api('/admin/users'), api('/admin/catalog')]);
    const tb = h('tbody');
    const row = (u) => h('tr', {},
      h('td', {}, h('b', {}, u.name), h('div', { class: 'small muted' }, u.email), u.owner ? h('span', { class: 'pill brand' }, 'Dono') : u.admin ? h('span', { class: 'pill' }, 'Admin') : null, u.blocked ? h('span', { class: 'pill bad' }, 'Bloqueado') : null),
      h('td', {}, u.unlimited ? '∞' : fmt(u.tokens)),
      h('td', {}, u.plan ? `${u.plan.name} até ${day(u.plan.until)}` : '—'),
      h('td', {}, `${u.voices}`),
      h('td', { class: 'small muted' }, day(u.created_at)),
      h('td', {}, u.owner ? '' : h('div', { class: 'row' },
        h('button', { class: 'btn sm', onclick: async () => {
          const d = prompt(`Tokens para somar à conta de ${u.name} (use - para tirar):`, '1000');
          if (!d) return;
          try { await api(`/admin/users/${u.id}/tokens`, { method: 'POST', body: { delta: Number(d) } }); toast('Saldo ajustado.'); ADMIN_reload(); } catch (e) { toast(e.message, true); }
        } }, 'Tokens'),
        h('button', { class: 'btn sm', onclick: async () => {
          const names = cat.plans.map((p) => `${p.id} = ${p.name}`).join(', ');
          const id = prompt(`Plano para ${u.name} (${names}; 0 = sem plano):`, String(u.plan?.id || cat.plans[0]?.id || 0));
          if (id === null) return;
          const days = Number(id) ? prompt('Por quantos dias?', '30') : '0';
          try { await api(`/admin/users/${u.id}/plan`, { method: 'POST', body: { plan_id: Number(id), days: Number(days) } }); toast('Plano atualizado.'); ADMIN_reload(); } catch (e) { toast(e.message, true); }
        } }, 'Plano'),
        state.user.owner && h('button', { class: 'btn sm danger', onclick: async () => {
          try { await api(`/admin/users/${u.id}/block`, { method: 'POST', body: { blocked: !u.blocked } }); ADMIN_reload(); } catch (e) { toast(e.message, true); }
        } }, u.blocked ? 'Desbloquear' : 'Bloquear'),
      )));
    tb.replaceChildren(...users.map(row));
    return h('div', { class: 'card', style: 'overflow:auto' }, h('table', {}, h('thead', {}, h('tr', {}, ['Cliente', 'Tokens', 'Plano', 'Vozes', 'Desde', ''].map((t) => h('th', {}, t)))), tb));
  },
  async catalogo() {
    const cat = await api('/admin/catalog');
    const edit = (kind, item = {}) => {
      const f = h('form', { class: 'stack' },
        h('h2', {}, item.id ? 'Editar' : 'Novo', kind === 'plans' ? ' plano' : ' pacote'),
        h('div', {}, h('label', { class: 'f' }, 'Nome'), h('input', { class: 'input', name: 'name', value: item.name || '', required: true })),
        h('div', {}, h('label', { class: 'f' }, 'Preço (R$)'), h('input', { class: 'input', name: 'price', value: item.price_cents ? (item.price_cents / 100).toFixed(2).replace('.', ',') : '', required: true })),
        h('div', {}, h('label', { class: 'f' }, kind === 'plans' ? 'Tokens por mês' : 'Tokens'), h('input', { class: 'input', name: 'tokens', type: 'number', value: item.tokens || '', required: true })),
        kind === 'plans' && h('div', {}, h('label', { class: 'f' }, 'Vozes clonadas permitidas'), h('input', { class: 'input', name: 'max_voices', type: 'number', value: item.max_voices ?? 3, required: true })),
        item.id && h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'active', checked: item.active }), 'À venda'),
        h('button', { class: 'btn primary', type: 'submit' }, 'Salvar'),
      );
      const close = modal(f);
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        const d = Object.fromEntries(new FormData(f));
        busy($('button[type=submit]', f), async () => { await api(`/admin/catalog/${kind}`, { method: 'POST', body: { ...d, id: item.id, active: item.id ? !!d.active : true } }); close(); ADMIN_reload(); });
      });
    };
    const table = (kind, rows) => h('div', { class: 'card' },
      h('div', { class: 'row between' }, h('h3', {}, kind === 'plans' ? 'Planos (30 dias)' : 'Pacotes de tokens'), h('button', { class: 'btn sm primary', onclick: () => edit(kind) }, '+ Novo')),
      h('table', {}, h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, h('b', {}, r.name), r.active ? '' : h('span', { class: 'pill' }, ' fora de venda')), h('td', {}, reaisC(r.price_cents)), h('td', {}, `${fmt(r.tokens)} tokens`), kind === 'plans' && h('td', {}, `${r.max_voices} vozes`), h('td', {}, h('button', { class: 'btn sm', onclick: () => edit(kind, r) }, 'Editar')))))));
    return h('div', { class: 'grid g2' }, table('plans', cat.plans), table('packs', cat.packs));
  },
  async cupons() {
    const list = await api('/admin/coupons');
    const f = h('form', { class: 'card stack' },
      h('h3', {}, 'Novo cupom'),
      h('p', { class: 'muted small' }, 'Quem tiver o código escolhe quantos tokens quer, sem pagar. O cupom não expira: para parar de valer, desative.'),
      h('div', {}, h('label', { class: 'f', for: 'cNew' }, 'Código (deixe vazio para gerar um difícil de adivinhar)'), h('input', { class: 'input', id: 'cNew', name: 'code', autocomplete: 'off', style: 'text-transform:uppercase' })),
      h('div', {}, h('label', { class: 'f', for: 'cNote' }, 'Anotação (para quem é)'), h('input', { class: 'input', id: 'cNote', name: 'note', placeholder: 'Ex.: Zayed AI, uso próprio' })),
      h('button', { class: 'btn primary', type: 'submit' }, 'Criar cupom'),
    );
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      busy($('button[type=submit]', f), async () => {
        const c = await api('/admin/coupons', { method: 'POST', body: Object.fromEntries(new FormData(f)) });
        toast(`Cupom ${c.code} criado.`);
        ADMIN_reload();
      });
    });
    const table = h('div', { class: 'card', style: 'overflow:auto' }, h('h3', {}, 'Cupons'), list.length ? h('table', {},
      h('thead', {}, h('tr', {}, ['Código', 'Anotação', 'Usos', 'Tokens dados', 'Criado', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, list.map((c) => h('tr', {},
        h('td', {}, h('b', {}, c.code), c.active ? '' : h('span', { class: 'pill bad' }, ' desativado')),
        h('td', { class: 'small muted' }, c.note || '—'), h('td', {}, fmt(c.uses)), h('td', {}, fmt(c.tokens_given)), h('td', { class: 'small muted' }, day(c.created_at)),
        h('td', {}, h('div', { class: 'row' },
          h('button', { class: 'btn sm', onclick: () => navigator.clipboard?.writeText(c.code).then(() => toast('Código copiado.')) }, 'Copiar'),
          h('button', { class: `btn sm ${c.active ? 'danger' : ''}`, onclick: async () => {
            try { await api(`/admin/coupons/${c.id}`, { method: 'POST', body: { active: !c.active } }); ADMIN_reload(); } catch (er) { toast(er.message, true); }
          } }, c.active ? 'Desativar' : 'Reativar'))))))) : h('p', { class: 'muted' }, 'Nenhum cupom criado.'));
    return h('div', { class: 'grid g2' }, f, table);
  },
  async ajustes() {
    const s = await api('/admin/settings');
    const field = (name, label, hint, type = 'text') => h('div', {}, h('label', { class: 'f' }, label), h('input', { class: 'input', name, type, value: s[name] ?? '' }), hint && h('div', { class: 'small muted', style: 'margin-top:4px' }, hint));
    const f = h('form', { class: 'grid g2' },
      h('div', { class: 'card stack' }, h('h3', {}, 'Motor de voz'),
        field('engine_url', 'Endereço do motor', s.engine_url_env ? `No .env: ${s.engine_url_env}` : 'Ex.: http://IP-DO-SERVIDOR-GPU:8800'),
        field('engine_token', 'Senha do motor (ENGINE_TOKEN)', 'A mesma configurada no servidor do motor.', 'password'),
        field('design_url', 'Endereço do motor de criação de voz', 'Ex.: http://IP-DO-SERVIDOR-GPU:8801 (usa a mesma senha)'),
        field('train_url', 'Endereço do serviço de clonagem profissional', 'O endereço que a Modal mostra ao publicar modal_train.py (usa a mesma senha)'),
        field('server_month_cost', 'Custo do servidor com GPU por mês (R$)', 'Usado no lucro estimado.', 'number')),
      h('div', { class: 'card stack' }, h('h3', {}, 'Preços e presentes'),
        field('clone_cost', 'Tokens por clonagem (ou para salvar uma voz criada)', '', 'number'),
        field('design_cost', 'Tokens por pedido de criação de voz com IA', '', 'number'),
        field('free_max_chars', 'Caracteres por áudio no plano grátis', 'Planos pagos: 5.000. Dono: sem limite.', 'number'),
        field('pro_cost', 'Tokens por clonagem profissional (treino de uma voz)', '', 'number'),
        field('signup_tokens', 'Tokens de boas-vindas no cadastro', '', 'number'),
        field('free_voices', 'Vozes próprias sem plano', '', 'number')),
      h('div', { class: 'card stack' }, h('h3', {}, 'Pagamentos (Mercado Pago)'),
        field('mp_token', 'Access Token de produção', s.mp_env ? 'Também há um token no .env (o daqui vale mais).' : 'Mercado Pago › Seu negócio › Credenciais.', 'password')),
      h('div', {}, h('button', { class: 'btn primary big', type: 'submit' }, 'Salvar ajustes')),
    );
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      busy($('button[type=submit]', f), async () => {
        const r = await api('/admin/settings', { method: 'PUT', body: Object.fromEntries(new FormData(f)) });
        state.config = await api('/config');
        toast(r.engine.ok ? 'Ajustes salvos. Motor de voz respondendo.' : `Ajustes salvos. Motor: ${r.engine.error}`, !r.engine.ok);
      });
    });
    return f;
  },
};
const ADMIN_reload = () => render();

render();
