// 잔고 캡처 인식 로직 (브라우저·Node 공용, 외부 의존성 없음).
//
// 미래에셋 앱 잔고 화면 캡처를 OCR한 단어 목록(위치 포함)에서 종목 행만 골라내고,
// 행마다 숫자끼리 검산한 뒤 텔레그램으로 보낼 텍스트를 만든다.
// 계좌번호·이름 같은 다른 글자는 "종목 행"으로 인식되지 않으므로 보낼 내용에 들어가지 않는다.

// 화면 너비 대비 숫자 열의 오른쪽 끝 위치 (2026-12 미래에셋 앱 샘플 기준).
export const LAYOUTS = {
  // 국내(연금저축·IRP·DC·ISA): 윗줄 종목명|평가손익|평가금액|현재가, 아랫줄 주문가능|보유수량|수익률|매입금액|평균단가
  domestic: {
    label: '국내',
    top: { pl: 0.582, eval: 0.805, price: 0.972 },
    bottom: { order: 0.166, qty: 0.36, rate: 0.582, cost: 0.805, avg: 0.972 },
    topRequired: ['pl', 'eval', 'price'],
    bottomRequired: ['qty', 'cost'],
    nameMax: 0.4,
  },
  // 해외 직투: 윗줄 종목명|티커|현재가|외화평가손익, 아랫줄 주문가능|보유수량|평균단가|수익률
  foreign: {
    label: '해외',
    top: { price: 0.697, pl: 0.947 },
    bottom: { order: 0.195, qty: 0.418, avg: 0.697, rate: 0.947 },
    topRequired: ['price', 'pl'],
    bottomRequired: ['qty'],
    nameMax: 0.45,
  },
};

const COLUMN_TOLERANCE = 0.07;

// ---------- 전처리 ----------

/** RGBA 픽셀을 OCR용 흑백으로 바꾼다. 밝기=max(R,G,B)라 빨강·파랑 숫자도 또렷해지고, 다크 테마면 반전한다. */
export function preprocessRGBA(data, width, height) {
  const n = width * height;
  let sum = 0;
  for (let i = 0; i < n * 4; i += 4) sum += Math.max(data[i], data[i + 1], data[i + 2]);
  const dark = sum / n < 128;
  for (let i = 0; i < n * 4; i += 4) {
    let v = Math.max(data[i], data[i + 1], data[i + 2]);
    if (dark) v = 255 - v;
    data[i] = data[i + 1] = data[i + 2] = v;
    data[i + 3] = 255;
  }
  return data;
}

// ---------- 숫자 해석 ----------

const NUM_RE = /^[-−–~]?\d[\d,.]*$/;

function cleanToken(text) {
  return String(text).replace(/[|()\[\]{}'"`:;]/g, '').trim();
}

export function isNumberToken(text) {
  const t = cleanToken(text);
  // 숫자 사이에 하이픈이 있으면(계좌번호 형태) 숫자 열로 취급하지 않는다.
  if (/\d-\d/.test(t)) return false;
  return NUM_RE.test(t);
}

/**
 * 열 종류에 맞춰 숫자를 해석한다. OCR이 쉼표를 점으로(혹은 그 반대로) 읽어도 형식이 정해져 있어 복원된다.
 *  int    : 원화 금액·국내 수량 — 구분 기호를 모두 버림
 *  price4 : 해외 현재가·평균단가 — 항상 소수 4자리
 *  dec2   : 외화 평가손익 — 항상 소수 2자리
 *  qty    : 해외 수량 — 소수 6자리(소수점 매수분)이거나 정수
 */
export function parseNumber(text, kind) {
  const t = cleanToken(text);
  const neg = /^[-−–~]/.test(t);
  const digits = t.replace(/[^\d]/g, '');
  if (!digits) return null;
  let v;
  if (kind === 'price4') v = Number(digits) / 1e4;
  else if (kind === 'dec2') v = Number(digits) / 100;
  else if (kind === 'qty') {
    const m = t.match(/[.,](\d+)$/);
    v = m && m[1].length === 6 ? Number(digits) / 1e6 : Number(digits);
  } else v = Number(digits);
  return neg ? -v : v;
}

// ---------- 줄 묶기·열 배정 ----------

/** OCR 단어({text,bbox:{x0,y0,x1,y1}})를 세로 위치로 묶어 줄 목록을 만든다. */
export function groupLines(words) {
  const ws = words
    .filter((w) => w.text && w.text.trim())
    .map((w) => ({ text: w.text.trim(), x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1, yc: (w.bbox.y0 + w.bbox.y1) / 2, h: w.bbox.y1 - w.bbox.y0 }))
    .sort((a, b) => a.yc - b.yc);
  if (!ws.length) return [];
  const hs = ws.map((w) => w.h).sort((a, b) => a - b);
  const medH = hs[Math.floor(hs.length / 2)] || 20;
  const lines = [];
  for (const w of ws) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(w.yc - last.yc) < medH * 0.6) {
      last.words.push(w);
      last.yc = last.words.reduce((s, x) => s + x.yc, 0) / last.words.length;
    } else lines.push({ yc: w.yc, words: [w] });
  }
  for (const l of lines) l.words.sort((a, b) => a.x0 - b.x0);
  return { lines, medH };
}

/** 숫자 토큰을 오른쪽 끝 위치가 가장 가까운 열에 배정한다. 같은 열에 두 개가 오면 실패. */
function assignColumns(tokens, anchors, width) {
  const out = {};
  for (const tok of tokens) {
    const r = tok.x1 / width;
    let best = null;
    let bestD = Infinity;
    for (const [key, pos] of Object.entries(anchors)) {
      const d = Math.abs(r - pos);
      if (d < bestD) { bestD = d; best = key; }
    }
    if (bestD > COLUMN_TOLERANCE) continue;
    if (out[best]) return null;
    out[best] = tok.text;
  }
  return out;
}

// ---------- 행 인식 ----------

/**
 * OCR 단어 목록에서 종목 행을 뽑는다.
 * 종목 행 = 윗줄(왼쪽에 글자 + 오른쪽 숫자 열) + 바로 아랫줄(숫자 열). 둘 중 하나라도 없으면(캡처 경계에서 잘린 행) 버린다.
 */
export function parseRows(words, width, layoutKey) {
  const L = LAYOUTS[layoutKey];
  const { lines, medH } = groupLines(words);
  const rows = [];
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    const nums = line.words.filter((w) => isNumberToken(w.text) && w.x0 / width > L.nameMax - 0.05);
    const texts = line.words.filter((w) => !isNumberToken(w.text) && w.x1 / width <= L.nameMax + 0.05);
    if (!texts.length) continue;
    const top = assignColumns(nums, L.top, width);
    if (!top || !L.topRequired.every((k) => top[k] != null)) continue;

    const next = lines[i + 1];
    if (next.yc - line.yc > medH * 3.5) continue;
    if (next.words.some((w) => !isNumberToken(w.text) && cleanToken(w.text).length > 1)) continue;
    const bottom = assignColumns(next.words.filter((w) => isNumberToken(w.text)), L.bottom, width);
    if (!bottom || !L.bottomRequired.every((k) => bottom[k] != null)) continue;

    rows.push(buildRow(layoutKey, texts, top, bottom));
    i++; // 아랫줄은 소비됨
  }
  return rows;
}

// OCR은 한글을 글자마다 띄워 읽는 경우가 많다 ("미 국 배 당") → 한글 사이 공백을 붙인다.
function joinName(parts) {
  return parts.join(' ').replace(/([가-힣])\s+(?=[가-힣])/g, '$1').slice(0, 30);
}

function buildRow(layoutKey, texts, top, bottom) {
  const nameParts = texts.map((w) => cleanToken(w.text)).filter(Boolean);
  if (layoutKey === 'foreign') {
    let ticker = null;
    for (let k = nameParts.length - 1; k >= 0; k--) {
      if (/^[A-Z][A-Z.]{0,5}$/.test(nameParts[k])) { ticker = nameParts[k]; nameParts.splice(k, 1); break; }
    }
    const row = {
      layout: 'foreign',
      name: joinName(nameParts),
      ticker,
      qty: parseNumber(bottom.qty, 'qty'),
      price: parseNumber(top.price, 'price4'),
      avg: bottom.avg != null ? parseNumber(bottom.avg, 'price4') : 0,
      pl: parseNumber(top.pl, 'dec2'),
    };
    return validateRow(row);
  }
  const row = {
    layout: 'domestic',
    name: joinName(nameParts),
    qty: parseNumber(bottom.qty, 'int'),
    price: parseNumber(top.price, 'int'),
    eval: parseNumber(top.eval, 'int'),
    cost: parseNumber(bottom.cost, 'int'),
    pl: parseNumber(top.pl, 'int'),
    avg: bottom.avg != null ? parseNumber(bottom.avg, 'int') : null,
  };
  return validateRow(row);
}

// ---------- 검산 ----------

/**
 * 행 안의 숫자끼리 맞는지 확인한다. 하나라도 틀리면 ok=false (보낼 내용에 자동으로 넣지 않음).
 * 국내: 평가금액 − 매입금액 = 평가손익, 수량 × 현재가 ≈ 평가금액(0.5%), 수량 × 평균단가 ≈ 매입금액(0.5%)
 * 해외: (현재가 − 평균단가) × 수량 ≈ 외화평가손익
 */
export function validateRow(row) {
  const problems = [];
  const bad = (v) => v == null || Number.isNaN(v);
  if (row.layout === 'domestic') {
    if (['qty', 'price', 'eval', 'cost', 'pl'].some((k) => bad(row[k]))) problems.push('숫자 누락');
    else {
      if (row.qty <= 0) problems.push('수량 0');
      const diff = row.eval - row.cost;
      if (Math.abs(diff - row.pl) > 1) {
        if (Math.abs(diff + row.pl) <= 1) row.pl = -row.pl; // 부호(−)만 못 읽은 경우
        else problems.push('평가−매입≠손익');
      }
      if (Math.abs(row.qty * row.price - row.eval) > Math.max(row.eval * 0.005, 10)) problems.push('수량×현재가≠평가');
      if (row.avg != null && row.cost > 0 && Math.abs(row.qty * row.avg - row.cost) > Math.max(row.cost * 0.005, 10)) problems.push('수량×평단≠매입');
    }
  } else {
    if (['qty', 'price', 'pl'].some((k) => bad(row[k]))) problems.push('숫자 누락');
    else {
      if (row.qty <= 0) problems.push('수량 0');
      const expect = (row.price - (row.avg || 0)) * row.qty;
      const tol = Math.max(0.02, Math.abs(row.pl) * 0.003);
      if (Math.abs(expect - row.pl) > tol) {
        if (Math.abs(expect + row.pl) <= tol) row.pl = -row.pl;
        else problems.push('(현재가−평단)×수량≠손익');
      }
    }
  }
  row.problems = problems;
  row.ok = problems.length === 0;
  return row;
}

/** 여러 캡처에서 나온 행을 합친다. 스크롤하며 겹쳐 찍힌 같은 행은 하나만 남긴다. */
export function mergeRows(rowLists) {
  const seen = new Map();
  for (const rows of rowLists) {
    for (const r of rows) {
      const key = r.layout === 'domestic' ? `${r.qty}|${r.eval}|${r.cost}` : `${r.qty}|${r.price}|${r.avg}`;
      const prev = seen.get(key);
      if (!prev || (!prev.ok && r.ok)) seen.set(key, r);
    }
  }
  return [...seen.values()];
}

// ---------- 전송 메시지 ----------

export const MESSAGE_HEADER = '#잔고 v1';

function safeName(s) {
  return String(s || '').replace(/[|\n\r@#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30);
}

function fmtNum(v) {
  return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(6)));
}

/**
 * 계좌 목록 [{alias, layout, capturedAt(ISO), cash(null|number), rows}]을 텔레그램 텍스트로 만든다.
 * 검산을 통과했거나 사용자가 직접 확인한 행(ok=true)만 넣는다.
 */
export function buildMessage(accounts) {
  const lines = [MESSAGE_HEADER];
  for (const acc of accounts) {
    const rows = acc.rows.filter((r) => r.ok);
    if (!rows.length) continue;
    const layout = LAYOUTS[acc.layout].label;
    const cash = acc.cash != null && acc.cash !== '' ? `|현금=${fmtNum(Number(acc.cash))}` : '';
    lines.push(`@${safeName(acc.alias)}|${acc.capturedAt}|${layout}${cash}`);
    for (const r of rows) {
      if (r.layout === 'domestic') lines.push([r.qty, r.price, r.eval, r.cost, r.pl].map(fmtNum).join('|') + '|' + safeName(r.name));
      else lines.push([r.qty, r.price, r.avg || 0, r.pl].map(fmtNum).join('|') + '|' + (r.ticker || '') + '|' + safeName(r.name));
    }
  }
  return lines.join('\n');
}
