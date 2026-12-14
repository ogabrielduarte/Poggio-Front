'use strict';
/* Poggio - front-end.
   MOCK=true  -> tudo funciona sem backend (login simulado, só no navegador).
   MOCK=false -> usa a API do backend (/api/...). */
const MOCK = false;

const $ = s => document.querySelector(s);
const wait = ms => new Promise(r => setTimeout(r, ms));
const LS = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v))
};
let notes = LS.get('poggio.notes', []);
let queue = LS.get('poggio.queue', []);   // fila de operações pendentes de envio
let user = LS.get('poggio.user', null);
let cur = null, syncing = false, timer;

/* ---------- Conversão front <-> backend ---------- */
const toServer = n => ({
  id: n.id,
  titulo: n.title,
  conteudo: n.body,
  criadaEm: new Date(n.created).toISOString(),
  atualizadaEm: new Date(n.updated).toISOString()
});
const fromServer = n => ({
  id: n.id,
  title: n.titulo,
  body: n.conteudo,
  created: Date.parse(n.criadaEm),
  updated: Date.parse(n.atualizadaEm)
});

/* ---------- API ---------- */
const api = {
  async auth(kind, data) {
    if (MOCK) {
      await wait(400);
      const users = LS.get('poggio.users', {});
      if (kind === 'signup') {
        if (users[data.email]) throw Error('Este e-mail já está cadastrado.');
        users[data.email] = { name: data.name, password: data.password };
        LS.set('poggio.users', users);
        return { name: data.name, email: data.email, token: 'mock' };
      }
      const u = users[data.email];
      if (!u || u.password !== data.password) throw Error('E-mail ou senha incorretos.');
      return { name: u.name, email: data.email, token: 'mock' };
    }
    const r = await fetch('/api/auth/' + (kind === 'signup' ? 'registro' : 'login'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nome: data.name, email: data.email, senha: data.password })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Error(j.erro || 'Não foi possível concluir.');
    return { name: j.usuario.nome, email: j.usuario.email, token: j.token };
  },

  // Envia a fila e devolve { notas, sincronizadoEm } com o que mudou no servidor.
  async push(ops) {
    if (MOCK) { await wait(300); return null; }
    const r = await fetch('/api/notas/sincronizar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + user.token },
      body: JSON.stringify({
        ultimaSincronizacao: LS.get('poggio.lastSync', null),
        notas: ops.map(o => o.op === 'delete'
          ? { id: o.id, excluida: true, atualizadaEm: new Date(o.ts).toISOString() }
          : toServer(o.note))
      })
    });
    if (r.status === 401) { const e = Error('auth'); e.auth = true; throw e; }
    if (!r.ok) throw Error('sync');
    return r.json();
  }
};

/* ---------- Telas ---------- */
function show(id) {
  ['home', 'login', 'signup', 'editor'].forEach(s => { $('#' + s).hidden = s !== id; });
  if (id === 'home') renderHome();
  scrollTo(0, 0);
}
document.addEventListener('click', e => {
  const a = e.target.closest('[data-go]');
  if (a) { e.preventDefault(); show(a.dataset.go); }
});

/* ---------- Tema ---------- */
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name=theme-color]').content = t === 'dark' ? '#151517' : '#f1f1f2';
}
applyTheme(LS.get('poggio.theme', matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light'));
$('#theme').onclick = () => {
  const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  LS.set('poggio.theme', t); applyTheme(t);
};

/* ---------- Grade ---------- */
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function renderHome() {
  const q = $('#search').value.trim().toLowerCase();
  const list = notes
    .filter(n => !q || (n.title + ' ' + n.body.replace(/<[^>]+>/g, ' ')).toLowerCase().includes(q))
    .sort((a, b) => b.updated - a.updated);
  $('#grid').innerHTML = list.map(n => `
    <article class="note" tabindex="0" data-id="${n.id}">
      ${n.title ? `<h3>${esc(n.title)}</h3>` : ''}
      <div class="txt">${n.body}</div>
      <time>${new Date(n.updated).toLocaleDateString('pt-BR', { day: 'numeric', month: 'short' })}</time>
    </article>`).join('');
  $('#empty').hidden = notes.length > 0;
  $('#account').textContent = user ? 'Sair' : 'Entrar';
  badge();
}
$('#search').oninput = renderHome;
$('#grid').addEventListener('click', e => { const c = e.target.closest('.note'); if (c) openEditor(c.dataset.id); });
$('#grid').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.click(); });
$('#fab').onclick = () => openEditor(null);

function logout() {
  user = null; queue = [];
  LS.set('poggio.user', null);
  LS.set('poggio.queue', []);
  LS.set('poggio.lastSync', null);   // a próxima conta começa a sincronização do zero
}
$('#account').onclick = () => {
  if (!user) return show('login');
  logout(); renderHome();
};

/* ---------- Login / cadastro ---------- */
document.querySelectorAll('.auth form').forEach(f => f.onsubmit = async e => {
  e.preventDefault();
  const err = f.querySelector('.error'), btn = f.querySelector('.btn');
  err.textContent = ''; btn.disabled = true;
  try {
    user = await api.auth(f.dataset.kind, Object.fromEntries(new FormData(f)));
    LS.set('poggio.user', user);
    LS.set('poggio.lastSync', null);
    // anotações criadas sem conta entram na fila para serem enviadas
    notes.forEach(n => enqueue({ op: 'upsert', id: n.id, note: n }));
    f.reset(); show('home'); sync();
  } catch (x) {
    err.textContent = navigator.onLine ? x.message : 'Sem conexão. Conecte-se à internet para entrar.';
  } finally { btn.disabled = false; }
});

/* ---------- Editor (criar / editar / excluir) ---------- */
const body = $('#body'), title = $('#title');
function openEditor(id) {
  cur = notes.find(n => n.id === id) || null;
  title.value = cur ? cur.title : '';
  body.innerHTML = cur ? cur.body : '';
  $('#del').hidden = !cur; $('#saved').textContent = '';
  show('editor'); (cur ? body : title).focus();
}
function save() {
  const html = body.innerHTML === '<br>' ? '' : body.innerHTML;
  if (!title.value.trim() && !body.textContent.trim() && !body.querySelector('.todo')) return;
  if (!cur) { cur = { id: crypto.randomUUID(), created: Date.now() }; notes.push(cur); }
  Object.assign(cur, { title: title.value.trim(), body: html, updated: Date.now() });
  LS.set('poggio.notes', notes);
  enqueue({ op: 'upsert', id: cur.id, note: cur });
  $('#saved').textContent = 'Salvo';
  sync();
}
function enqueue(item) {
  if (!user) return;
  queue = queue.filter(q => q.id !== item.id).concat({ ...item, ts: Date.now() });
  LS.set('poggio.queue', queue);
}
const autosave = () => { $('#saved').textContent = ''; clearTimeout(timer); timer = setTimeout(save, 700); };
body.addEventListener('input', autosave); title.addEventListener('input', autosave);
$('#back').onclick = () => { clearTimeout(timer); save(); show('home'); };
$('#del').onclick = () => {
  if (!cur || !confirm('Excluir esta anotação?')) return;
  notes = notes.filter(n => n.id !== cur.id); LS.set('poggio.notes', notes);
  enqueue({ op: 'delete', id: cur.id }); clearTimeout(timer); cur = null; show('home'); sync();
};

/* Formatação: botões não roubam o foco/seleção do texto */
document.querySelector('.tools').addEventListener('mousedown', e => e.preventDefault());
document.querySelector('.tools').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  body.focus();
  if (b.dataset.cmd) document.execCommand(b.dataset.cmd);
  else if (b.dataset.fs) document.execCommand('fontSize', false, b.dataset.fs);
  else if (b.id === 'todo') document.execCommand('insertHTML', false, '<div class="todo"><span class="box" contenteditable="false"></span><span>&#8203;</span></div>');
  autosave();
});
body.addEventListener('click', e => {
  const box = e.target.closest('.box');
  if (box) { box.parentElement.classList.toggle('done'); autosave(); }
});

/* ---------- Sincronização offline <-> banco ---------- */
function badge() {
  const p = $('#sync');
  p.hidden = !user;
  p.textContent = !navigator.onLine ? `Offline${queue.length ? ' · ' + queue.length + ' pendente(s)' : ''}`
    : queue.length ? `${queue.length} pendente(s)` : 'Sincronizado';
}

// Aplica localmente o que veio do servidor (outros dispositivos).
function merge(remote) {
  for (const r of remote) {
    const i = notes.findIndex(n => n.id === r.id);
    if (r.excluida) {
      if (i >= 0) {
        if (cur && cur.id === r.id) cur = null;
        notes.splice(i, 1);
      }
      continue;
    }
    const n = fromServer(r);
    if (i < 0) notes.push(n);
    else if (n.updated > notes[i].updated) Object.assign(notes[i], n);
  }
  LS.set('poggio.notes', notes);
  if (!$('#home').hidden) renderHome();
}

async function sync() {
  badge();
  // roda também com a fila vazia, para baixar as mudanças de outros dispositivos
  if (!user || !navigator.onLine || syncing) return;
  syncing = true;
  const ops = [...queue];
  try {
    const res = await api.push(ops);
    queue = queue.filter(q => !ops.includes(q)); LS.set('poggio.queue', queue);
    if (res) { merge(res.notas); LS.set('poggio.lastSync', res.sincronizadoEm); }
  } catch (e) {
    if (e.auth) {                       // token expirado/inválido: pede novo login
      logout(); syncing = false; show('login'); return;
    }
    /* outros erros: mantém na fila e tenta de novo depois */
  }
  syncing = false; badge();
}
addEventListener('online', sync); addEventListener('offline', badge);
setInterval(sync, 30000);

/* ---------- Início ---------- */
show('home'); sync();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
