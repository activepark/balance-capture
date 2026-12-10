// 잔고 캡처 화면 로직. 이미지는 폰 안에서만 처리하고, 검산을 통과한 종목 행 텍스트만 텔레그램 공유로 넘긴다.
import { LAYOUTS, preprocessRGBA, parseRows, mergeRows, validateRow, buildMessage } from './core.js';

const STORAGE_KEY = 'capture.accounts.v1';
const MAX_MESSAGE = 3500; // 텔레그램 한도 4,096자보다 여유 있게

const $ = (sel, root = document) => root.querySelector(sel);
const state = { config: [], accounts: [] };
let workerPromise = null;

// ---------- 계좌 설정 (이 폰의 localStorage에만 저장) ----------

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveConfig(list) {
  state.config = list;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); } catch { /* 저장 불가(사생활 보호 모드 등) — 이번 세션만 사용 */ }
}

function configFromText(text) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = l.match(/^(\S+)\s*(국내|해외)?$/);
    if (!m) return null;
    return { alias: m[1], layout: m[2] === '해외' ? 'foreign' : 'domestic' };
  }).filter(Boolean);
}

function configToText(list) {
  return list.map((a) => `${a.alias} ${LAYOUTS[a.layout].label}`).join('\n');
}

/** PC에서 만든 설정 링크(#setup=...)로 들어오면 계좌 목록을 저장한다. 주소창 #뒤 값은 서버로 전송되지 않는다. */
function importSetupFromHash() {
  if (!location.hash.startsWith('#setup')) return null;
  const m = location.hash.match(/^#setup=([A-Za-z0-9_-]+)/);
  let notice = '설정 링크를 읽지 못했어요 (링크가 잘렸을 수 있음). 오른쪽 위 "계좌 설정"에 목록을 붙여넣어 주세요.';
  if (m) {
    try {
      const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const list = JSON.parse(new TextDecoder().decode(bytes));
      const clean = list
        .filter((a) => a && typeof a.alias === 'string' && /^[^\s|@#]{1,40}$/.test(a.alias))
        .map((a) => ({ alias: a.alias, layout: a.layout === 'foreign' ? 'foreign' : 'domestic' }));
      if (clean.length) {
        saveConfig(clean);
        notice = `계좌 ${clean.length}개를 저장했어요.`;
      }
    } catch { /* 아래 안내 문구로 처리 */ }
  }
  history.replaceState(null, '', location.pathname);
  return notice;
}

// ---------- OCR ----------

function getWorker(onProgress) {
  if (!workerPromise) {
    const base = new URL('./vendor/', location.href).href;
    workerPromise = Tesseract.createWorker(['kor', 'eng'], 1, {
      workerPath: base + 'worker.min.js',
      corePath: base + 'core',
      langPath: base + 'lang',
      workerBlobURL: false,
      gzip: true,
      logger: (m) => { if (m.status && m.progress != null) onProgress?.(m); },
    }).catch((e) => { workerPromise = null; throw e; });
  }
  return workerPromise;
}

async function fileToCanvas(file) {
  const bmp = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close?.();
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  preprocessRGBA(img.data, canvas.width, canvas.height);
  ctx.putImageData(img, 0, 0);
  return canvas;
}

async function recognizeFile(file, layout) {
  const canvas = await fileToCanvas(file);
  const worker = await getWorker(setLoadingProgress);
  const { data } = await worker.recognize(canvas, {}, { blocks: true });
  const words = (data.blocks || []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words)));
  const width = canvas.width;
  canvas.width = canvas.height = 0; // 메모리 해제
  return parseRows(words, width, layout);
}

function setLoadingProgress(m) {
  if (m.status.includes('loading')) setProgress(`인식 엔진 준비 중… ${Math.round(m.progress * 100)}% (처음 한 번만 오래 걸려요)`);
}

function setProgress(text) {
  $('#progress').textContent = text;
}

// ---------- 시각 ----------

function kstIso(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return d.toISOString().slice(0, 19) + '+09:00';
}

function kstLabel(ms) {
  const iso = kstIso(ms);
  return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))} ${iso.slice(11, 16)}`;
}

function captureTime(files) {
  const now = Date.now();
  const times = [...files].map((f) => f.lastModified).filter((t) => t > 0 && t <= now + 60000);
  return times.length ? Math.min(...times) : now;
}

// ---------- 계좌 처리 ----------

async function addImages(alias, files) {
  const cfg = state.config.find((a) => a.alias === alias);
  if (!cfg || !files.length) return;
  let acc = state.accounts.find((a) => a.alias === alias);
  if (!acc) {
    acc = { alias, layout: cfg.layout, capturedAtMs: captureTime(files), cash: '', rows: [], notes: [] };
    state.accounts.push(acc);
  } else {
    acc.capturedAtMs = Math.min(acc.capturedAtMs, captureTime(files));
  }
  const list = [...files];
  for (let i = 0; i < list.length; i++) {
    setProgress(`${alias}: ${i + 1}/${list.length}장 인식 중…`);
    try {
      const rows = await recognizeFile(list[i], acc.layout);
      if (!rows.length) acc.notes.push(`${i + 1}번째 사진에서 종목 행을 찾지 못했어요 (잔고 화면인지 확인)`);
      acc.rows = mergeRows([acc.rows, rows]);
    } catch (e) {
      acc.notes.push(`${i + 1}번째 사진 처리 실패: ${e.message || e}`);
    }
    render();
  }
  setProgress('');
}

// ---------- 화면 ----------

const COLS = {
  domestic: [['qty', '수량'], ['price', '현재가'], ['eval', '평가금액'], ['cost', '매입금액'], ['pl', '평가손익']],
  foreign: [['ticker', '티커'], ['qty', '수량'], ['price', '현재가'], ['avg', '평단'], ['pl', '손익($)']],
};

function fmt(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'string') return v;
  return v.toLocaleString('ko-KR', { maximumFractionDigits: 6 });
}

function parseInput(v) {
  const t = String(v).replace(/[,\s]/g, '');
  if (t === '' || t === '-') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function renderAccount(acc) {
  const node = $('#tpl-account').content.firstElementChild.cloneNode(true);
  $('.acc-alias', node).textContent = acc.alias;
  const okCount = acc.rows.filter((r) => r.ok).length;
  const meta = [`캡처 ${kstLabel(acc.capturedAtMs)}`, `${LAYOUTS[acc.layout].label}`, `종목 ${acc.rows.length}개 중 검산 통과 ${okCount}개`];
  $('.acc-meta', node).textContent = meta.join(' · ') + (acc.notes.length ? '\n' + acc.notes.join('\n') : '');
  $('.acc-meta', node).style.whiteSpace = 'pre-line';

  const table = $('.rows', node);
  const cols = COLS[acc.layout];
  const head = table.createTHead().insertRow();
  for (const label of ['종목(참고)', ...cols.map((c) => c[1]), '검산', '']) {
    const th = document.createElement('th');
    th.textContent = label;
    head.appendChild(th);
  }
  const body = table.createTBody();
  acc.rows.forEach((row, idx) => {
    const tr = body.insertRow();
    tr.className = row.ok ? 'ok' : 'bad';
    const nameTd = tr.insertCell();
    nameTd.className = 'name';
    nameTd.textContent = row.name || '—';
    for (const [key] of cols) {
      const td = tr.insertCell();
      const input = document.createElement('input');
      input.value = fmt(row[key]);
      if (key === 'ticker') {
        input.inputMode = 'text';
        input.addEventListener('change', () => { row.ticker = input.value.trim().toUpperCase() || null; renderSend(); });
      } else {
        input.inputMode = 'decimal';
        input.addEventListener('change', () => {
          row[key] = parseInput(input.value);
          validateRow(row);
          render();
        });
      }
      td.appendChild(input);
    }
    const st = tr.insertCell();
    st.className = 'st';
    st.textContent = row.ok ? '✅' : '❌';
    if (!row.ok) {
      const p = document.createElement('span');
      p.className = 'problem';
      p.textContent = row.problems.join(', ');
      st.appendChild(p);
    }
    const del = tr.insertCell();
    del.className = 'del';
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = '✕';
    b.title = '이 행 빼기';
    b.addEventListener('click', () => { acc.rows.splice(idx, 1); render(); });
    del.appendChild(b);
  });

  const cash = $('.acc-cash', node);
  cash.value = acc.cash;
  cash.addEventListener('change', () => {
    const v = parseInput(cash.value);
    acc.cash = v == null ? '' : v;
    cash.value = fmt(acc.cash);
    renderSend();
  });
  $('.acc-remove', node).addEventListener('click', () => {
    state.accounts = state.accounts.filter((a) => a !== acc);
    render();
  });
  $('.acc-more', node).addEventListener('change', (e) => {
    addImages(acc.alias, e.target.files);
    e.target.value = '';
  });
  return node;
}

function messageParts() {
  const accs = state.accounts.map((a) => ({
    alias: a.alias, layout: a.layout, capturedAt: kstIso(a.capturedAtMs), cash: a.cash === '' ? null : a.cash, rows: a.rows,
  })).filter((a) => a.rows.some((r) => r.ok));
  const parts = [];
  let current = [];
  for (const a of accs) {
    const trial = buildMessage([...current, a]);
    if (current.length && trial.length > MAX_MESSAGE) {
      parts.push(buildMessage(current));
      current = [a];
    } else current.push(a);
  }
  if (current.length) parts.push(buildMessage(current));
  return parts;
}

function renderSend() {
  const parts = messageParts();
  const box = $('#send-parts');
  box.replaceChildren();
  $('#send').hidden = parts.length === 0;
  parts.forEach((text, i) => {
    const wrap = document.createElement('div');
    wrap.className = 'send-part';
    const pre = document.createElement('pre');
    pre.className = 'msg';
    pre.textContent = text;
    const row = document.createElement('div');
    row.className = 'row';
    const label = parts.length > 1 ? ` (${i + 1}/${parts.length})` : '';
    if (navigator.share) {
      const share = document.createElement('button');
      share.type = 'button';
      share.className = 'primary';
      share.textContent = `텔레그램으로 보내기${label}`;
      share.addEventListener('click', async () => {
        try {
          await navigator.share({ text });
          share.textContent = `공유함${label} ✓`;
        } catch { /* 사용자가 취소 */ }
      });
      row.appendChild(share);
    }
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = navigator.share ? 'ghost' : 'primary';
    copy.textContent = `복사${label}`;
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = `복사됨${label} ✓`;
      } catch {
        copy.textContent = '복사 실패 — 글자를 길게 눌러 복사';
      }
    });
    row.appendChild(copy);
    wrap.append(pre, row);
    box.appendChild(wrap);
  });
}

function render() {
  const hasConfig = state.config.length > 0;
  $('#setup-needed').hidden = hasConfig;
  $('#add').hidden = !hasConfig;
  const sel = $('#sel-account');
  const prev = sel.value;
  sel.replaceChildren(...state.config.map((a) => new Option(`${a.alias} (${LAYOUTS[a.layout].label})`, a.alias)));
  if (prev) sel.value = prev;
  $('#accounts').replaceChildren(...state.accounts.map(renderAccount));
  renderSend();
}

// ---------- 시작 ----------

function init() {
  const setupNotice = importSetupFromHash();
  state.config = state.config.length ? state.config : loadConfig();

  $('#file-input').addEventListener('change', (e) => {
    addImages($('#sel-account').value, e.target.files);
    e.target.value = '';
  });
  $('#btn-reset').addEventListener('click', () => { state.accounts = []; render(); });
  $('#btn-settings').addEventListener('click', () => {
    $('#settings-text').value = configToText(state.config);
    $('#settings').hidden = false;
    $('#settings').scrollIntoView({ behavior: 'smooth' });
  });
  $('#btn-settings-close').addEventListener('click', () => { $('#settings').hidden = true; });
  $('#btn-settings-save').addEventListener('click', () => {
    saveConfig(configFromText($('#settings-text').value));
    $('#settings').hidden = true;
    render();
  });
  render();
  if (setupNotice) {
    setProgress(setupNotice);
    if (!state.config.length) $('#setup-needed p').textContent = setupNotice;
  }
}

init();
