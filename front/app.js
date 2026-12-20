'use strict';
/* Poggio - front-end conectado à API (/api). Funciona offline: as alterações entram numa fila
   e são enviadas quando houver conexão e login. */

const $ = s => document.querySelector(s);
const LS = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v))
};
let notes = LS.get('poggio.notes', []);
let queue = LS.get('poggio.queue', []);   // operações pendentes de envio
let tags = LS.get('poggio.tags', []);     // etiquetas (cache para uso offline)
let since = LS.get('poggio.since', 0);    // instante do servidor na última sincronização
let user = LS.get('poggio.user', null);
let filtro = null, cur = null, syncing = false, timer;
const persist = () => {
  LS.set('poggio.notes', notes); LS.set('poggio.queue', queue);
  LS.set('poggio.tags', tags); LS.set('poggio.since', since);
};

/* ---------- API ---------- */
const API_URL = 'https://poggio-back.vercel.app/api'; // domínio do backend
async function http(method, url, body) {
  let r;
  try {
    r = await fetch(API_URL + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: 'Bearer ' + user.token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch { const e = Error('Sem conexão com o servidor.'); e.offline = true; throw e; }
  if (r.status === 204) return null;
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = Error(d.message || 'Erro inesperado.'); e.status = r.status; throw e; }
  return d;
}
const api = {
  auth: (kind, d) => http('POST', '/auth/' + kind, d),
  sync: ops => http('POST', '/notes/sync', { ops, since }),
  tags: {
    list: () => http('GET', '/tags'),
    add: d => http('POST', '/tags', d),
    edit: (id, d) => http('PUT', '/tags/' + id, d),
    del: id => http('DELETE', '/tags/' + id)
  }
};

/* ---------- Telas ---------- */
const SCREENS = ['home', 'login', 'signup', 'editor', 'tags'];
function show(id) {
  SCREENS.forEach(s => { $('#' + s).hidden = s !== id; });
  if (id === 'home') renderHome();
  if (id === 'tags') renderTags();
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

/* ---------- Grade principal ---------- */
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const tagOf = id => tags.find(t => t.id === id);

function renderHome() {
  if (filtro && !tagOf(filtro)) filtro = null;
  const q = $('#search').value.trim().toLowerCase();
  const list = notes
    .filter(n => !filtro || n.etiquetaId === filtro)
    .filter(n => !q || (n.title + ' ' + n.body.replace(/<[^>]+>/g, ' ')).toLowerCase().includes(q))
    .sort((a, b) => b.updated - a.updated);
  $('#grid').innerHTML = list.map(n => {
    const t = tagOf(n.etiquetaId);
    return `<article class="note" tabindex="0" data-id="${n.id}">
      ${n.title ? `<h3>${esc(n.title)}</h3>` : ''}
      <div class="txt">${n.body}</div>
      ${t ? `<span class="chip"><i style="background:${esc(t.cor)}"></i>${esc(t.nome)}</span>` : ''}
      <time>${new Date(n.updated).toLocaleDateString('pt-BR', { day: 'numeric', month: 'short' })}</time>
    </article>`;
  }).join('');
  $('#empty').hidden = list.length > 0;
  $('#empty').innerHTML = notes.length
    ? '<h2>Nada encontrado</h2><p>Tente outra busca ou etiqueta.</p>'
    : '<h2>Nenhuma anotação ainda</h2><p>Toque no botão + para criar a primeira.</p>';
  $('#filters').hidden = !user;
  $('#filters').innerHTML =
    `<button class="chip-btn ${filtro ? '' : 'on'}" data-f="">Todas</button>` +
    tags.map(t => `<button class="chip-btn ${filtro === t.id ? 'on' : ''}" data-f="${t.id}"><i style="background:${esc(t.cor)}"></i>${esc(t.nome)}</button>`).join('') +
    `<button class="chip-btn" data-manage>⚙ Etiquetas</button>`;
  $('#account').textContent = user ? 'Sair' : 'Entrar';
  badge();
}
$('#search').oninput = renderHome;
$('#filters').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  if ('manage' in b.dataset) return show('tags');
  filtro = b.dataset.f || null; renderHome();
};
$('#grid').addEventListener('click', e => { const c = e.target.closest('.note'); if (c) openEditor(c.dataset.id); });
$('#grid').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.click(); });
$('#fab').onclick = () => openEditor(null);
$('#account').onclick = () => user ? logout() : show('login');

/* ---------- Login / cadastro ---------- */
document.querySelectorAll('.auth form').forEach(f => f.onsubmit = async e => {
  e.preventDefault();
  const err = f.querySelector('.error'), btn = f.querySelector('.btn');
  err.textContent = ''; btn.disabled = true;
  try {
    user = await api.auth(f.dataset.kind, Object.fromEntries(new FormData(f)));
    LS.set('poggio.user', user);
    since = 0;
    notes.forEach(n => enqueue({ op: 'upsert', id: n.id, note: n })); // notas feitas sem conta sobem agora
    persist(); f.reset(); show('home'); sync();
  } catch (x) {
    err.textContent = x.message;
  } finally { btn.disabled = false; }
});
function logout(expired) {
  if (!expired && queue.length && !confirm('Há alterações ainda não enviadas ao servidor. Sair mesmo assim? Elas serão perdidas.')) return;
  user = null; notes = []; queue = []; tags = []; since = 0; filtro = null;
  LS.set('poggio.user', null); persist();
  show(expired ? 'login' : 'home');
}

/* ---------- Editor (criar / editar / excluir) ---------- */
const body = $('#body'), title = $('#title'), tagsel = $('#tagsel');
function fillTagSelect(sel) {
  tagsel.hidden = !user;
  tagsel.innerHTML = '<option value="">Sem etiqueta</option>' +
    tags.map(t => `<option value="${t.id}">${esc(t.nome)}</option>`).join('');
  tagsel.value = tagOf(sel) ? sel : '';
}
function openEditor(id) {
  cur = notes.find(n => n.id === id) || null;
  title.value = cur ? cur.title : '';
  body.innerHTML = cur ? cur.body : '';
  fillTagSelect(cur?.etiquetaId);
  $('#del').hidden = !cur; $('#saved').textContent = '';
  show('editor'); (cur ? body : title).focus();
}
function save() {
  const html = body.innerHTML === '<br>' ? '' : body.innerHTML;
  if (!title.value.trim() && !body.textContent.trim() && !body.querySelector('.todo')) return;
  if (!cur) { cur = { id: crypto.randomUUID(), created: Date.now() }; notes.push(cur); }
  Object.assign(cur, { title: title.value.trim(), body: html, updated: Date.now(), etiquetaId: tagsel.value || null });
  enqueue({ op: 'upsert', id: cur.id, note: cur });
  persist();
  $('#saved').textContent = 'Salvo';
  sync();
}
function enqueue(item) {
  if (!user) return;
  queue = queue.filter(q => q.id !== item.id).concat({ ...item, ts: Date.now() });
}
const autosave = () => { $('#saved').textContent = ''; clearTimeout(timer); timer = setTimeout(save, 700); };
body.addEventListener('input', autosave); title.addEventListener('input', autosave);
tagsel.addEventListener('change', autosave);
$('#back').onclick = () => { clearTimeout(timer); save(); cur = null; show('home'); };
$('#del').onclick = () => {
  if (!cur || !confirm('Excluir esta anotação?')) return;
  notes = notes.filter(n => n.id !== cur.id);
  enqueue({ op: 'delete', id: cur.id }); persist();
  clearTimeout(timer); cur = null; show('home'); sync();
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

/* ---------- Etiquetas (CRUD, exige login e conexão) ---------- */
const tagErr = m => { $('#tagerr').textContent = m || ''; };
function renderTags() {
  tagErr();
  $('#taglist').innerHTML = tags.map(t => `
    <div class="row" data-id="${t.id}">
      <input type="color" value="${esc(t.cor)}" aria-label="Cor">
      <input class="nm" value="${esc(t.nome)}" maxlength="40" aria-label="Nome">
      <button class="icon" data-del aria-label="Excluir etiqueta">🗑</button>
    </div>`).join('');
  $('#tagempty').hidden = tags.length > 0;
}
const sortTags = () => tags.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
$('#tagsback').onclick = () => show('home');
$('#tagform').onsubmit = async e => {
  e.preventDefault(); tagErr();
  const f = e.target;
  try {
    tags.push(await api.tags.add({ nome: f.nome.value, cor: f.cor.value }));
    sortTags(); persist(); f.nome.value = ''; renderTags();
  } catch (x) { tagErr(x.message); }
};
$('#taglist').addEventListener('change', async e => {
  const row = e.target.closest('.row'); if (!row) return;
  const [cor, nome] = row.querySelectorAll('input');
  try {
    const i = tags.findIndex(t => t.id === row.dataset.id);
    tags[i] = await api.tags.edit(row.dataset.id, { nome: nome.value, cor: cor.value });
    sortTags(); persist(); tagErr();
  } catch (x) { tagErr(x.message); renderTags(); tagErr(x.message); }
});
$('#taglist').addEventListener('click', async e => {
  if (!e.target.closest('[data-del]')) return;
  const id = e.target.closest('.row').dataset.id;
  if (!confirm('Excluir esta etiqueta? As anotações continuam, apenas sem etiqueta.')) return;
  try {
    await api.tags.del(id);
    tags = tags.filter(t => t.id !== id);
    notes.forEach(n => { if (n.etiquetaId === id) n.etiquetaId = null; });
    if (filtro === id) filtro = null;
    persist(); renderTags();
  } catch (x) { tagErr(x.message); }
});

/* ---------- Sincronização (envia a fila e baixa mudanças de outros aparelhos) ---------- */
function badge() {
  const p = $('#sync'); p.hidden = !user;
  const n = queue.length ? ` · ${queue.length} pendente(s)` : '';
  p.textContent = !navigator.onLine ? 'Offline' + n : syncing ? 'Sincronizando…'
    : queue.length ? `${queue.length} pendente(s)` : 'Sincronizado';
}
const pronta = m => ({ id: m.id, title: m.title, body: m.body, created: m.created, updated: m.updated, etiquetaId: m.etiquetaId });
async function sync() {
  badge();
  if (!user || !navigator.onLine || syncing) return;
  syncing = true; badge();
  const ops = [...queue];
  try {
    const r = await api.sync(ops);
    queue = queue.filter(q => !ops.includes(q));
    for (const m of r.mudancas) {
      if (cur && !$('#editor').hidden && m.id === cur.id) continue; // não mexe na nota aberta
      const i = notes.findIndex(n => n.id === m.id);
      if (m.deleted) { if (i > -1 && notes[i].updated <= m.updated) notes.splice(i, 1); }
      else if (i < 0) notes.push(pronta(m));
      else if (m.updated > notes[i].updated) Object.assign(notes[i], pronta(m));
    }
    since = r.servidor;
    tags = await api.tags.list().catch(() => tags);
    persist();
    if (!$('#home').hidden) renderHome();
  } catch (e) {
    if (e.status === 401) { syncing = false; return logout(true); } // sessão expirada
    // sem rede ou erro do servidor: a fila continua e tentamos de novo depois
  }
  syncing = false; badge();
}
addEventListener('online', sync); addEventListener('offline', badge);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
setInterval(sync, 30000);

/* ---------- Início ---------- */
show('home'); sync();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
