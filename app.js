'use strict';

const LS_DATA = 'readingLog.data';
const LS_CFG = 'readingLog.github';
const SCHEMA_VERSION = 1;

const STATUSES = [
  ['want', '想讀'],
  ['owned', '已買未讀'],
  ['reading', '閱讀中'],
  ['done', '讀完'],
  ['dropped', '放棄'],
];
const FORMATS = [
  ['paper', '紙本'],
  ['readmoo', '讀墨'],
  ['other', '其他'],
];
const label = (pairs, key) => (pairs.find(p => p[0] === key) || [null, key])[1];

const $ = id => document.getElementById(id);
const state = {
  books: [],      // includes tombstones ({deleted: true}) so deletions survive a merge
  sha: null,      // sha of the remote file as last seen
  dirty: false,   // local changes not yet pushed
  filter: 'all',
  q: '',
  editingId: null,
};

/* ---------- local storage ---------- */

function readLS(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function writeLS(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch { /* storage unavailable: keep working in memory */ }
}
function saveLocal() {
  writeLS(LS_DATA, { books: state.books, sha: state.sha, dirty: state.dirty });
}

/* ---------- data helpers ---------- */

function mergeBooks(a, b) {
  const byId = new Map();
  for (const book of [...a, ...b]) {
    if (!book || !book.id) continue;
    const cur = byId.get(book.id);
    if (!cur || (book.updatedAt || '') > (cur.updatedAt || '')) byId.set(book.id, book);
  }
  return [...byId.values()];
}
function serialize() {
  return JSON.stringify({ version: SCHEMA_VERSION, books: state.books }, null, 2) + '\n';
}
function parseFile(text) {
  const data = JSON.parse(text);
  const books = Array.isArray(data) ? data : data.books;
  if (!Array.isArray(books)) throw new Error('檔案格式不正確');
  return books;
}
const normalize = s => (s || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

/* ---------- GitHub storage ---------- */

function b64encode(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}
function apiUrl(cfg) {
  const path = cfg.path.split('/').map(encodeURIComponent).join('/');
  return `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${path}`;
}
function headers(cfg) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${cfg.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
}
async function describeError(res) {
  if (res.status === 401) return '權杖無效或已過期';
  if (res.status === 403) return '權杖沒有這個 repo 的寫入權限';
  if (res.status === 404) return '找不到 repo 或分支（或權杖沒有權限）';
  let msg = '';
  try { msg = (await res.json()).message || ''; } catch { /* ignore */ }
  return `GitHub 回應 ${res.status} ${msg}`.trim();
}

// Returns {books, sha}; a missing file is an empty list with sha null.
async function fetchRemote(cfg) {
  const res = await fetch(`${apiUrl(cfg)}?ref=${encodeURIComponent(cfg.branch)}`, { headers: headers(cfg), cache: 'no-store' });
  if (res.status === 404) {
    // Tell "file not created yet" apart from "repo/branch unreachable".
    const repo = await fetch(`https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/branches/${encodeURIComponent(cfg.branch)}`, { headers: headers(cfg), cache: 'no-store' });
    if (!repo.ok) throw new Error(await describeError(repo));
    return { books: [], sha: null };
  }
  if (!res.ok) throw new Error(await describeError(res));
  const body = await res.json();
  const text = b64decode(body.content || '');
  return { books: text.trim() ? parseFile(text) : [], sha: body.sha };
}
async function putRemote(cfg) {
  const body = { message: '更新書單', content: b64encode(serialize()), branch: cfg.branch };
  if (state.sha) body.sha = state.sha;
  return fetch(apiUrl(cfg), { method: 'PUT', headers: headers(cfg), body: JSON.stringify(body) });
}

let syncChain = Promise.resolve();
function sync() {
  syncChain = syncChain.then(doSync);
  return syncChain;
}
async function doSync() {
  const cfg = readLS(LS_CFG);
  if (!cfg) return setSync('local');
  setSync('busy');
  try {
    const remote = await fetchRemote(cfg);
    state.books = state.dirty ? mergeBooks(remote.books, state.books) : remote.books;
    state.sha = remote.sha;
    saveLocal();
    render();
    for (let attempt = 0; state.dirty && attempt < 3; attempt++) {
      const res = await putRemote(cfg);
      if (res.ok) {
        state.sha = (await res.json()).content.sha;
        state.dirty = false;
      } else if (res.status === 409 || res.status === 422) {
        // The file changed on another device: merge and try again.
        const latest = await fetchRemote(cfg);
        state.books = mergeBooks(latest.books, state.books);
        state.sha = latest.sha;
        render();
      } else {
        throw new Error(await describeError(res));
      }
    }
    if (state.dirty) throw new Error('檔案持續被其他裝置更新，請稍後再試');
    saveLocal();
    setSync('ok');
  } catch (err) {
    saveLocal();
    setSync('error', navigator.onLine === false ? '離線中，上線後會再同步' : err.message);
  }
}

function setSync(kind, message) {
  const btn = $('syncBtn');
  btn.dataset.state = kind;
  $('syncText').textContent = {
    local: '本機模式',
    busy: '同步中…',
    ok: '已同步',
    error: '同步失敗',
  }[kind];
  btn.title = message || '同步設定';
}

function commit() {
  state.dirty = true;
  saveLocal();
  render();
  sync();
}

/* ---------- rendering ---------- */

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props || {});
  node.append(...children);
  return node;
}
const liveBooks = () => state.books.filter(b => !b.deleted);

function render() {
  const books = liveBooks();
  const counts = { all: books.length };
  for (const b of books) counts[b.status] = (counts[b.status] || 0) + 1;

  $('filters').replaceChildren(...[['all', '全部'], ...STATUSES].map(([key, text]) => {
    const btn = el('button', { type: 'button' }, text, el('span', { className: 'n' }, String(counts[key] || 0)));
    btn.setAttribute('aria-pressed', String(state.filter === key));
    btn.addEventListener('click', () => { state.filter = key; render(); });
    return btn;
  }));

  const q = normalize(state.q);
  const shown = books
    .filter(b => state.filter === 'all' || b.status === state.filter)
    .filter(b => !q || normalize(`${b.title} ${b.author} ${b.isbn}`).includes(q))
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

  $('list').replaceChildren(...shown.map(b => {
    const meta = [b.author, label(FORMATS, b.format), b.finished && `${b.finished} 讀完`].filter(Boolean).join('・');
    const row = el('button', { type: 'button', className: 'book' },
      el('span', { className: 'title' }, b.title),
      el('span', { className: `badge ${b.status}` }, label(STATUSES, b.status)),
      el('span', { className: 'meta' }, meta));
    row.addEventListener('click', () => openBook(b.id));
    return el('li', null, row);
  }));

  const empty = $('empty');
  empty.hidden = shown.length > 0;
  empty.textContent = books.length ? '沒有符合的書' : '還沒有書，按「＋ 新增」開始記錄';
}

/* ---------- book dialog ---------- */

const bookForm = $('bookForm');
const FIELDS = ['title', 'author', 'publisher', 'status', 'format', 'isbn', 'purchased', 'started', 'finished', 'note'];

function fillSelect(select, pairs) {
  select.replaceChildren(...pairs.map(([value, text]) => el('option', { value }, text)));
}

function openBook(id) {
  const book = state.books.find(b => b.id === id);
  state.editingId = book ? id : null;
  bookForm.reset();
  const values = book || { status: 'want', format: 'paper', title: state.q.trim() };
  for (const f of FIELDS) bookForm.elements[f].value = values[f] || '';
  $('bookDlgTitle').textContent = book ? '編輯書籍' : '新增書籍';
  $('deleteBtn').hidden = !book;
  checkDuplicate();
  $('bookDlg').showModal();
}

function checkDuplicate() {
  const title = normalize(bookForm.elements.title.value);
  const isbn = normalize(bookForm.elements.isbn.value);
  const hits = liveBooks().filter(b => b.id !== state.editingId &&
    ((title && normalize(b.title) === title) || (isbn && normalize(b.isbn) === isbn)));
  const warn = $('dupWarn');
  warn.hidden = hits.length === 0;
  warn.textContent = hits.length
    ? '書單裡已有：' + hits.map(b => `《${b.title}》（${label(FORMATS, b.format)}・${label(STATUSES, b.status)}）`).join('、')
    : '';
}

/* ---------- book lookup (NeoDB, then Google Books) ---------- */

let lookupTimer = 0;
let lookupAbort = null;

function clearSuggest() {
  clearTimeout(lookupTimer);
  if (lookupAbort) lookupAbort.abort();
  $('suggest').hidden = true;
  $('suggest').replaceChildren();
}
function scheduleLookup(query) {
  clearSuggest();
  query = query.trim();
  const digits = query.replace(/[-\s]/g, '');
  const isIsbn = /^(\d{9}[\dXx]|\d{13})$/.test(digits);
  if (query.length < 2 || (/^[\d-\s]+$/.test(query) && !isIsbn)) return;
  lookupTimer = setTimeout(() => lookup(isIsbn ? `isbn:${digits}` : query), 450);
}
// Traditional Chinese editions first: Taiwan / Hong Kong ISBN ranges, or a zh-tw / zh-hk language tag.
function isTraditional(isbn, languages) {
  return /^978(957|986|626|962|988)/.test(isbn) || languages.some(l => /^zh-(tw|hk|hant)/i.test(l));
}
async function searchNeoDB(q, signal) {
  const res = await fetch('https://neodb.social/api/catalog/search?category=book&query=' + encodeURIComponent(q.replace(/^isbn:/, '')), { signal });
  if (!res.ok) throw new Error(String(res.status));
  return ((await res.json()).data || []).map(b => ({
    title: b.display_title || b.title || '',
    author: (b.author || []).join('、'),
    publisher: b.pub_house || '',
    year: b.pub_year ? String(b.pub_year) : '',
    isbn: b.isbn || '',
    languages: b.language || [],
  }));
}
const LS_GKEY = 'readingLog.googleBooksKey';

function mapGoogle(data) {
  return (data.items || []).map(item => {
    const v = item.volumeInfo || {};
    const ids = v.industryIdentifiers || [];
    return {
      title: v.title || '',
      author: (v.authors || []).join('、'),
      publisher: v.publisher || '',
      year: (v.publishedDate || '').slice(0, 4),
      isbn: (ids.find(i => i.type === 'ISBN_13') || ids.find(i => i.type === 'ISBN_10') || {}).identifier || '',
      languages: v.language ? [v.language] : [],
    };
  });
}
async function searchGoogle(q, signal) {
  const base = 'https://www.googleapis.com/books/v1/volumes?printType=books&maxResults=10&country=TW&key='
    + encodeURIComponent(readLS(LS_GKEY)) + '&q=' + encodeURIComponent(q);
  // Ask for Traditional Chinese first; if that finds nothing, ask again unrestricted and filter here.
  for (const extra of ['&langRestrict=zh-TW', '']) {
    const res = await fetch(base + extra, { signal });
    if (!res.ok) {
      // Pass on Google's own explanation so a key problem can be told apart from a quota one.
      let reason = '';
      try {
        const e = (await res.json()).error;
        const codes = [...(e.errors || []), ...(e.details || [])].map(d => d.reason).filter(Boolean);
        reason = [e.message, ...new Set(codes)].filter(Boolean).join(' / ');
      } catch { /* no details */ }
      throw new Error(`${res.status} ${reason}`.trim());
    }
    const items = mapGoogle(await res.json());
    const kept = extra ? items : items.filter(b => isTraditional(b.isbn, b.languages));
    if (kept.length) return kept;
  }
  return [];
}
async function lookup(q) {
  lookupAbort = new AbortController();
  const { signal } = lookupAbort;
  const box = $('suggest');
  const hasKey = Boolean(readLS(LS_GKEY));
  // With a personal key Google Books goes first; NeoDB fills in what it misses.
  const sources = hasKey ? [['Google Books', searchGoogle], ['NeoDB', searchNeoDB]] : [['NeoDB', searchNeoDB]];
  let items = [];
  const notes = [];
  try {
    for (const [name, search] of sources) {
      try {
        items = (await search(q, signal)).filter(b => b.title && (search === searchGoogle || isTraditional(b.isbn, b.languages)));
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        notes.push(name === 'Google Books' ? `Google Books 查詢失敗：${err.message}` : `${name} 暫時無法查詢`);
      }
      if (items.length) break;
    }
  } catch { return; }
  const rows = items.slice(0, 10).map(b => {
    const btn = el('button', { type: 'button' },
      el('span', { className: 'title' }, b.title),
      el('span', { className: 'meta' }, [b.author, b.publisher, b.year, b.isbn].filter(Boolean).join('・')));
    btn.addEventListener('click', () => {
      for (const f of ['title', 'author', 'publisher', 'isbn']) if (b[f]) bookForm.elements[f].value = b[f];
      clearSuggest();
      checkDuplicate();
    });
    return el('li', null, btn);
  });
  if (!rows.length) rows.push(el('li', { className: 'none' }, '查不到繁體書目，請手動填寫'));
  rows.push(...notes.map(n => el('li', { className: 'none' }, n)));
  box.replaceChildren(...rows);
  box.hidden = false;
}

for (const name of ['title', 'isbn']) {
  const onChange = e => {
    checkDuplicate();
    // Skip half-typed input from a Chinese input method; compositionend fires when it settles.
    if (!e.isComposing) scheduleLookup(e.target.value);
  };
  bookForm.elements[name].addEventListener('input', onChange);
  bookForm.elements[name].addEventListener('compositionend', onChange);
}
$('bookDlg').addEventListener('close', clearSuggest);
bookForm.elements.status.addEventListener('change', () => {
  const { status, started, finished } = bookForm.elements;
  if (status.value === 'reading' && !started.value) started.value = today();
  if (status.value === 'done' && !finished.value) finished.value = today();
});

bookForm.addEventListener('submit', () => {
  const now = new Date().toISOString();
  const existing = state.books.find(b => b.id === state.editingId);
  const book = existing || { id: newId(), createdAt: now };
  for (const f of FIELDS) book[f] = bookForm.elements[f].value.trim();
  book.updatedAt = now;
  if (!existing) state.books.push(book);
  commit();
});

$('deleteBtn').addEventListener('click', () => {
  const book = state.books.find(b => b.id === state.editingId);
  if (!book || !confirm(`確定刪除《${book.title}》？`)) return;
  const i = state.books.indexOf(book);
  state.books[i] = { id: book.id, deleted: true, updatedAt: new Date().toISOString() };
  $('bookDlg').close();
  commit();
});
$('cancelBtn').addEventListener('click', () => $('bookDlg').close());
$('addBtn').addEventListener('click', () => openBook(null));
$('search').addEventListener('input', e => { state.q = e.target.value; render(); });

/* ---------- GitHub settings dialog ---------- */

const cfgForm = $('cfgForm');
const CFG_FIELDS = ['owner', 'repo', 'branch', 'path', 'token'];

$('syncBtn').addEventListener('click', () => {
  const cfg = readLS(LS_CFG);
  if (cfg) {
    for (const f of CFG_FIELDS) cfgForm.elements[f].value = cfg[f] || '';
  } else if (!cfgForm.elements.owner.value) {
    // On GitHub Pages the address already says which repo this site lives in.
    const host = location.hostname.match(/^([^.]+)\.github\.io$/);
    if (host) {
      cfgForm.elements.owner.value = host[1];
      cfgForm.elements.repo.value = location.pathname.split('/')[1] || `${host[1]}.github.io`;
    }
  }
  const { owner, repo, path } = cfgForm.elements;
  $('cfgWhere').textContent = owner.value ? `${owner.value}/${repo.value}/${path.value}` : '尚未設定';
  $('cfgAdvanced').open = !owner.value || !repo.value;
  $('disconnectBtn').hidden = !cfg;
  cfgForm.elements.googleKey.value = readLS(LS_GKEY) || '';
  const msg = $('cfgMsg');
  const failed = $('syncBtn').dataset.state === 'error';
  msg.hidden = !failed;
  msg.textContent = failed ? $('syncBtn').title : '';
  $('cfgDlg').showModal();
});

cfgForm.addEventListener('submit', async e => {
  e.preventDefault();
  const cfg = {};
  for (const f of CFG_FIELDS) cfg[f] = cfgForm.elements[f].value.trim();
  cfg.path = cfg.path.replace(/^\/+/, '');
  writeLS(LS_GKEY, cfgForm.elements.googleKey.value.trim() || null);
  const msg = $('cfgMsg');
  msg.hidden = false;
  // Checked here rather than by the browser: it cannot point at a field inside the collapsed section.
  const missing = CFG_FIELDS.find(f => !cfg[f]);
  if (missing) {
    if (missing !== 'token') $('cfgAdvanced').open = true;
    msg.textContent = missing === 'token' ? '請貼上存取權杖' : '請展開「儲存位置」把欄位填完整';
    return;
  }
  msg.textContent = '測試連線中…';
  try {
    await fetchRemote(cfg);
  } catch (err) {
    msg.textContent = `連線失敗：${err.message}`;
    return;
  }
  writeLS(LS_CFG, cfg);
  // Whatever is on this device gets merged into the remote file.
  state.dirty = liveBooks().length > 0 || state.dirty;
  state.sha = null;
  $('cfgDlg').close();
  sync();
});

$('disconnectBtn').addEventListener('click', () => {
  if (!confirm('中斷後資料只會留在這台裝置，確定嗎？')) return;
  writeLS(LS_CFG, null);
  state.sha = null;
  saveLocal();
  $('cfgDlg').close();
  setSync('local');
});
$('cfgCancelBtn').addEventListener('click', () => $('cfgDlg').close());

/* ---------- export / import ---------- */

$('exportBtn').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([serialize()], { type: 'application/json' }));
  el('a', { href: url, download: `books-${today()}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const incoming = parseFile(await file.text());
    const before = liveBooks().length;
    state.books = mergeBooks(state.books, incoming);
    commit();
    alert(`匯入完成，新增 ${liveBooks().length - before} 本`);
  } catch (err) {
    alert(`匯入失敗：${err.message}`);
  }
});

/* ---------- start ---------- */

fillSelect(bookForm.elements.status, STATUSES);
fillSelect(bookForm.elements.format, FORMATS);

const cached = readLS(LS_DATA);
if (cached && Array.isArray(cached.books)) {
  state.books = cached.books;
  state.sha = cached.sha || null;
  state.dirty = Boolean(cached.dirty);
}
render();
sync();
window.addEventListener('online', sync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
