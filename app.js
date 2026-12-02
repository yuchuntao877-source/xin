'use strict';

/* ==========================================================
   交易手记 v1.0
   只记两件事：每天的心得、每一笔买卖的心得（配 K 线截图 + 盈亏）
   数据全部在本机 IndexedDB，不发任何网络请求。
   ========================================================== */

/* ---------------- 小工具 ---------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseKey = k => {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const now = new Date();
const TODAY_KEY = ymd(now);
const BUILD = '1.2.3';

const fn = (n, d = 2) => {
  const v = Number(n) || 0;
  const s = Math.abs(v).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
  return (v < 0 ? '-' : '') + s;
};
const fsign = (n, d = 2) => {
  const v = Number(n) || 0;
  const s = Math.abs(v).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
  return (v > 0 ? '+' : v < 0 ? '-' : '') + s;
};
const cls = n => (n > 0 ? 'up' : n < 0 ? 'down' : '');
const sideText = s => (s === 'buy' ? '买' : s === 'sell' ? '卖' : 'T');
const sideFull = s => (s === 'buy' ? '买入' : s === 'sell' ? '卖出' : '做 T');

/* 手续费：万 2.5，最低 5 元（券商常见档位） */
const FEE_RATE = 0.00025;
const FEE_MIN = 5;
const calcFee = (price, qty) => {
  const raw = (Number(price) || 0) * (Number(qty) || 0) * FEE_RATE;
  if (!raw) return 0;
  return +Math.max(FEE_MIN, raw).toFixed(2);
};

/* ---------------- 运行期状态 ---------------- */
let trades = [];
let reviews = {};
let quotes = [];
let settings = { theme: 'dark', zoom: 1, updown: 'cn', noteZoom: 1, lastExport: '' };

const thumbUrls = new Map();   // 图片 id -> 缩略图 objectURL（列表、表单用）
const fullUrls = new Map();    // 图片 id -> 原图 objectURL（只在看大图/裁剪时创建）
const imgSizes = new Map();    // 图片 id -> 占用字节
let imgBytes = 0;

const PLACEHOLDER = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="210" viewBox="0 0 320 210">' +
  '<rect width="320" height="210" fill="#1a1f28"/>' +
  '<text x="160" y="112" font-size="13" fill="#6c7488" text-anchor="middle">图片已丢失</text></svg>'
);

const shotUrl = id => thumbUrls.get(id) || PLACEHOLDER;

const ui = {
  side: 'buy',
  sub: 'flow',
  star: 4,
  calMonth: new Date(now.getFullYear(), now.getMonth(), 1),
  noteDate: TODAY_KEY,
  noteTab: 'mine',
  qtag: '',
  editingId: null,
  editingQuote: null,
  draftShots: [],
  reviewShots: [],
  query: '',
  sheet: null
};

/* ==========================================================
   计算
   ========================================================== */
/* 一条「做 T」记录按一买一卖两条腿参与持仓推算；普通记录原样返回 */
function expandLegs(list) {
  const out = [];
  (list || []).forEach(t => {
    if (t.side === 't' && t.buy && t.sell) {
      out.push({
        id: t.id + '#b', tradeId: t.id, date: t.date, time: t.time, seq: 0,
        side: 'buy', price: t.buy.price, qty: t.buy.qty, fee: t.buy.fee || 0,
        code: t.code, name: t.name
      });
      out.push({
        id: t.id + '#s', tradeId: t.id, date: t.date, time: t.time, seq: 1,
        side: 'sell', price: t.sell.price, qty: t.sell.qty, fee: t.sell.fee || 0,
        code: t.code, name: t.name, pnl: t.pnl
      });
    } else {
      out.push(t);
    }
  });
  return out;
}

/* 按 日期 → 时间 → 腿序 排好：同一条 T 里永远是先买后卖 */
function byTime(a, b) {
  const ka = a.date + ' ' + (a.time || '') + ' ' + (a.seq == null ? 0 : a.seq);
  const kb = b.date + ' ' + (b.time || '') + ' ' + (b.seq == null ? 0 : b.seq);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

function computePositions(list) {
  const map = new Map();
  expandLegs(list).slice()
    .sort(byTime)
    .forEach(t => {
      const key = t.code || t.name;
      const p = map.get(key) || { code: t.code, name: t.name, qty: 0, cost: 0 };
      if (t.side === 'buy') {
        const total = p.cost * p.qty + t.price * t.qty + (t.fee || 0);
        p.qty += t.qty;
        p.cost = p.qty ? total / p.qty : 0;
        p.name = t.name;
      } else {
        // 卖得比记录里的持仓多，说明之前的买入没记全；这里按持仓归零处理，不产生负数
        p.qty = Math.max(0, p.qty - t.qty);
        p.name = t.name;
      }
      if (p.qty > 0.0001) map.set(key, p); else map.delete(key);
    });
  return Array.from(map.values());
}

/* 卖出数量超过已记录买入的票 —— 多半是漏记了买入，单独列出来提醒 */
function oversoldStocks(list) {
  const held = new Map();
  const bad = new Map();
  expandLegs(list).slice().sort(byTime).forEach(t => {
    const key = t.code || t.name;
    const q = held.get(key) || 0;
    if (t.side === 'buy') {
      held.set(key, q + t.qty);
    } else {
      if (t.qty > q + 0.0001) {
        bad.set(key, { key, name: t.name, code: t.code, date: t.date, sold: t.qty, held: q });
      }
      held.set(key, Math.max(0, q - t.qty));
    }
  });
  return Array.from(bad.values());
}

const dayPnl = key => trades.filter(t => t.date === key).reduce((s, t) => s + (t.pnl || 0), 0);
const totalPnl = () => trades.reduce((s, t) => s + (t.pnl || 0), 0);
const dayCount = key => trades.filter(t => t.date === key).length;

function streak() {
  let n = 0;
  let d = new Date(now);
  if (!reviews[ymd(d)]) d = addDays(d, -1);
  while (reviews[ymd(d)]) {
    n++;
    d = addDays(d, -1);
  }
  return n;
}

/* ==========================================================
   持久化
   ========================================================== */
let saveTimer = null;

function snapshot() {
  return {
    version: 1,
    savedAt: new Date().toISOString(),
    trades, reviews, quotes, settings
  };
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}

async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    await Store.put('kv', { k: 'state', v: snapshot() });
  } catch (e) {
    showFatal('保存失败：' + (e.message || e));
  }
}

async function loadAll() {
  const rec = await Store.get('kv', 'state');
  if (rec && rec.v) {
    trades = Array.isArray(rec.v.trades) ? rec.v.trades : [];
    reviews = rec.v.reviews && typeof rec.v.reviews === 'object' ? rec.v.reviews : {};
    quotes = Array.isArray(rec.v.quotes) ? rec.v.quotes : [];
    settings = Object.assign({ theme: 'dark', zoom: 1, updown: 'cn', fit: 'cover', boxW: 100, boxH: 150, lastExport: '' }, rec.v.settings || {});
  }
  const imgs = (await Store.all('img')) || [];
  imgBytes = 0;
  const needThumb = [];
  imgs.forEach(it => {
    if (!it || !it.id || !it.blob) return;
    const bytes = (it.bytes || it.blob.size || 0) + (it.thumbBytes || (it.thumb ? it.thumb.size : 0));
    imgSizes.set(it.id, bytes);
    imgBytes += bytes;
    // thumbsV=3 才是按宽度生成的新缩略图；更早的那批宽度太小，显示会糊，后台重做
    if (it.thumb && it.thumbsV === 3) {
      thumbUrls.set(it.id, URL.createObjectURL(it.thumb));
    } else {
      thumbUrls.set(it.id, URL.createObjectURL(it.blob));
      needThumb.push(it);
    }
  });

  if (needThumb.length) {
    setTimeout(async () => {
      let changed = false;
      for (const it of needThumb) {
        try {
          const thumb = await Store.makeThumb(it.thumb && it.thumbsV === 3 ? it.thumb : it.blob);
          await Store.put('img', {
            id: it.id, blob: it.blob, bytes: it.bytes,
            thumb, thumbBytes: thumb.size, thumbsV: 3,
            at: it.at
          });
          thumbUrls.set(it.id, URL.createObjectURL(thumb));
          changed = true;
        } catch (e) { /* 单张失败就算了 */ }
      }
      if (changed) renderAll();
    }, 400);
  }
}

/* ==========================================================
   图片
   ========================================================== */
async function addImage(file) {
  if (file.size > 15 * 1024 * 1024) {
    throw new Error('这张图超过 15MB，先在相册里裁小一点');
  }
  const { full: blob, thumb, thumbW, thumbH } = await Store.processImage(file);   // 一次解码，出两张
  const id = Store.newId();
  await Store.put('img', {
    id, blob, bytes: blob.size,
    thumb, thumbBytes: thumb.size, thumbW, thumbH, thumbsV: 3,
    at: Date.now()
  });
  thumbUrls.set(id, URL.createObjectURL(thumb));
  imgSizes.set(id, blob.size + thumb.size);
  imgBytes += blob.size + thumb.size;
  return id;
}

async function getFullUrl(id) {
  if (!id) return null;
  if (fullUrls.has(id)) return fullUrls.get(id);
  try {
    const rec = await Store.get('img', id);
    if (!rec || !rec.blob) return thumbUrls.get(id) || null;
    const url = URL.createObjectURL(rec.blob);
    fullUrls.set(id, url);
    return url;
  } catch (e) {
    return thumbUrls.get(id) || null;
  }
}

async function removeImages(ids) {
  for (const id of ids) {
    const t = thumbUrls.get(id);
    if (t) URL.revokeObjectURL(t);
    thumbUrls.delete(id);
    const f = fullUrls.get(id);
    if (f) URL.revokeObjectURL(f);
    fullUrls.delete(id);
    if (imgSizes.has(id)) {
      imgBytes = Math.max(0, imgBytes - imgSizes.get(id));
      imgSizes.delete(id);
    }
    try { await Store.del('img', id); } catch (e) { /* 忽略 */ }
  }
}

async function gcImages() {
  try {
    const used = new Set();
    trades.forEach(t => (t.shots || []).forEach(id => used.add(id)));
    Object.keys(reviews).forEach(k => (reviews[k].shots || []).forEach(id => used.add(id)));
    ui.draftShots.forEach(id => used.add(id));
    ui.reviewShots.forEach(id => used.add(id));
    // 只读 key，不读 blob，避免图多了以后每次保存都卡一下
    const keys = (await Store.keys('img')) || [];
    const dead = keys.filter(k => !used.has(k));
    if (dead.length) await removeImages(dead);
  } catch (e) { /* 回收失败不影响使用 */ }
}

/* ==========================================================
   渲染：今日
   ========================================================== */
function recMedia(shots) {
  if (!shots.length) return '';
  // 只有一张图时不要套横向滚动容器——嵌套滚动在 iOS 上最容易掉帧
  return `
    <div class="rec-media">
      ${shots.length === 1
        ? `<img class="rec-single" src="${shotUrl(shots[0])}" loading="lazy" decoding="async" data-view="${shots[0]}" alt="">`
        : `<div class="rec-track">${shots.map(id => `<img src="${shotUrl(id)}" loading="lazy" decoding="async" data-view="${id}" alt="">`).join('')}</div>`}
      ${shots.length > 1 ? `<span class="rec-count">${shots.length} 张 · 左右滑</span>` : ''}
    </div>`;
}

function recItem(t, opts = {}) {
  if (t.side === 't' && t.buy && t.sell) return tCard(tGroups([t])[0]);
  const d = parseKey(t.date);
  const dateLabel = opts.showDate ? `${d.getMonth() + 1}月${d.getDate()}日 · ` : '';
  const pnlHtml = t.side === 'sell'
    ? `<span class="rec-pnl num ${cls(t.pnl)}">${t.pnl == null ? '—' : fsign(t.pnl)}</span>`
    : '<span class="rec-pnl" style="color:var(--text-3);font-size:var(--fs-sm)">持仓中</span>';
  const tags = (t.reasons || []).map(r => `<i>${esc(r)}</i>`).join('') + (t.mood ? `<i class="mood">${esc(t.mood)}</i>` : '');
  return `
    <article class="rec" data-trade="${t.id}" role="button" tabindex="0">
      ${recMedia(t.shots || [])}
      <div class="rec-body">
        <div class="rec-meta">
          <span class="badge ${t.side}">${sideText(t.side)}</span>
          <span class="rec-name">${esc(t.name)}</span>
          <span class="code">${esc(t.code || '')}</span>
          ${pnlHtml}
        </div>
        <div class="rec-sub">${dateLabel}${fn(t.price)} × ${t.qty}${t.fee ? ' · 手续费 ' + fn(t.fee) : ''}${opts.showDate ? ' · ' + t.time : ''}</div>
        <p class="rec-note ${t.note ? '' : 'muted'}">${t.note ? esc(t.note) : '（还没写心得）'}</p>
        ${tags ? `<div class="rec-tags">${tags}</div>` : ''}
      </div>
    </article>`;
}

/* 把同一天、同一只票的买卖合成一组；既有买又有卖的就是「做了 T」 */
function tGroups(list) {
  const map = new Map();
  const order = [];
  list.forEach(t => {
    // 一条「做 T」记录本身就是一组：一买一卖两条腿
    if (t.side === 't' && t.buy && t.sell) {
      const g = {
        key: t.id, name: t.name, code: t.code, date: t.date, record: t,
        legs: [
          { id: t.id, side: 'buy', price: t.buy.price, qty: t.buy.qty, fee: t.buy.fee || 0, time: t.time, pnl: null },
          { id: t.id, side: 'sell', price: t.sell.price, qty: t.sell.qty, fee: t.sell.fee || 0, time: t.time, pnl: t.pnl }
        ]
      };
      map.set(t.id, g);
      order.push(g);
      return;
    }
    const key = (t.code || t.name) + '|' + t.date;
    let g = map.get(key);
    if (!g) {
      g = { key, name: t.name, code: t.code, date: t.date, legs: [] };
      map.set(key, g);
      order.push(g);
    }
    g.legs.push(t);
  });
  order.forEach(g => {
    if (g.record) {
      const t = g.record;
      g.isT = true;
      g.hasPnl = t.pnl != null;
      g.pnl = t.pnl || 0;
      g.fee = (t.buy.fee || 0) + (t.sell.fee || 0);
      g.netQty = t.buy.qty - t.sell.qty;
      g.note = t.note || '';
      g.shots = t.shots || [];
      g.reasons = t.reasons || [];
      g.mood = t.mood || '';
      g.lastTime = t.time || '';
      return;
    }
    g.legs.sort((a, b) => (a.time < b.time ? -1 : 1));
    const sells = g.legs.filter(t => t.side === 'sell');
    g.isT = g.legs.some(t => t.side === 'buy') && sells.length > 0;
    g.hasPnl = sells.some(t => t.pnl != null);
    g.pnl = sells.reduce((s, t) => s + (t.pnl || 0), 0);
    g.fee = g.legs.reduce((s, t) => s + (t.fee || 0), 0);
    g.netQty = g.legs.reduce((s, t) => s + (t.side === 'buy' ? t.qty : -t.qty), 0);
    g.note = (g.legs.find(t => t.note) || {}).note || '';
    g.shots = [...new Set(g.legs.flatMap(t => t.shots || []))];
    g.reasons = [...new Set(g.legs.flatMap(t => t.reasons || []))];
    g.mood = (g.legs.find(t => t.mood) || {}).mood || '';
    g.lastTime = g.legs.reduce((m, t) => (t.time > m ? t.time : m), '');
  });
  return order.sort((a, b) => (a.lastTime < b.lastTime ? 1 : -1));
}

function tCard(g) {
  if (!g.isT) return recItem(g.legs[0]);
  const legs = g.legs.map(t => `
    <button class="t-leg" data-trade="${t.id}">
      <span class="badge ${t.side}">${sideText(t.side)}</span>
      <span class="t-price num">${fn(t.price)}</span>
      <span class="t-x">×</span>
      <span class="t-qty num">${t.qty}</span>
    </button>`).join('');
  const tags = g.reasons.map(r => `<i>${esc(r)}</i>`).join('') + (g.mood ? `<i class="mood">${esc(g.mood)}</i>` : '');
  const head = g.record ? '一次记录 · ' : `${g.legs.length} 单 · `;
  return `
    <article class="rec rec-t" data-trade="${g.legs[0].id}" role="button" tabindex="0">
      ${recMedia(g.shots)}
      <div class="rec-body">
        <div class="rec-meta">
          <span class="badge t">T</span>
          <span class="rec-name">${esc(g.name)}</span>
          <span class="code">${esc(g.code || '')}</span>
          <span class="rec-pnl num ${g.hasPnl ? cls(g.pnl) : ''}">${g.hasPnl ? fsign(g.pnl) : '—'}</span>
        </div>
        <div class="t-legs">${legs}</div>
        <div class="rec-sub">${head}手续费合计 ${fn(g.fee)}${g.netQty ? '' : ' · 已对冲'}</div>
        <p class="rec-note ${g.note ? '' : 'muted'}">${g.note ? esc(g.note) : '（这笔 T 没写下单心得）'}</p>
        ${tags ? `<div class="rec-tags">${tags}</div>` : ''}
      </div>
    </article>`;
}

function renderShots(sel, arr, who) {
  const box = $(sel);
  if (!box) return;
  box.innerHTML = arr.map((id, i) => `
    <div class="shot">
      <img src="${shotUrl(id)}" loading="lazy" decoding="async" data-view="${id}" alt="">
      <button class="shot-crop" data-crop="${i}" data-who="${who}">裁剪</button>
      <button class="shot-x" data-rm="${i}" data-who="${who}" aria-label="删除">✕</button>
    </div>`).join('') + `
    <button class="shot-add" type="button" data-add="${who}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
      <span>添加 K 线截图</span>
    </button>`;
}

function renderHome() {
  $('#homeDate').textContent = `${now.getMonth() + 1}月${now.getDate()}日`;
  const totalDays = Object.keys(reviews).length;
  $('#homeWeek').textContent = totalDays ? `${WEEK[now.getDay()]} · 已记 ${totalDays} 天` : `${WEEK[now.getDay()]} · 还没有记录`;

  const today = trades.filter(t => t.date === TODAY_KEY);
  const pnl = dayPnl(TODAY_KEY);
  const hero = $('#heroPnl');
  hero.textContent = today.length ? fsign(pnl) : '—';
  hero.className = 'hero-num num ' + (today.length ? cls(pnl) : '');
  const todayLegs = expandLegs(today);
  const fee = todayLegs.reduce((s, t) => s + (t.fee || 0), 0);
  const sells = todayLegs.filter(t => t.side === 'sell').length;
  const tCount = tGroups(today).filter(g => g.isT).length;
  $('#heroMeta').textContent = today.length
    ? `${today.length} 笔${tCount ? `（${tCount} 次 T）` : ''} · 卖出 ${sells} 笔 · 手续费 ${fn(fee)}`
    : '今天还没有交易记录';

  $('#todayTrades').innerHTML = today.length
    ? tGroups(today).map(tCard).join('')
    : '<p class="empty">点上面的「＋ 记一笔」开始</p>';

  const empty = !trades.length && !Object.keys(reviews).length;
  $('#onboard').hidden = !empty;

  const rv = reviews[TODAY_KEY];
  const pill = $('#noteStar');
  if (rv && (rv.text || (rv.shots || []).length)) {
    pill.textContent = '★'.repeat(rv.star || 0);
    pill.classList.add('star');
    const linked = (rv.checks || []).length;
    $('#todayNote').innerHTML = `
      <p class="note-text">${esc(rv.text || '')}</p>
      <div class="note-meta">
        ${rv.plan ? `<i>明日：${esc(rv.plan)}</i>` : ''}
        ${linked ? `<i>标记做对 ${linked} 笔</i>` : ''}
        ${rv.shots && rv.shots.length ? `<i>${rv.shots.length} 张图</i>` : ''}
      </div>`;
  } else {
    pill.textContent = '还没写';
    pill.classList.remove('star');
    $('#todayNote').innerHTML = '<p class="note-text" style="color:var(--text-3)">今天还没写心得。哪怕只写一句「今天为什么没做」，也比空白强。</p>';
  }

  const keys = Object.keys(reviews).filter(k => k !== TODAY_KEY).sort().reverse().slice(0, 2);
  $('#recentNotes').innerHTML = keys.length ? keys.map(key => {
    const r = reviews[key];
    const d = parseKey(key);
    const p = dayPnl(key);
    return `
      <div class="ti" data-note="${key}" role="button" tabindex="0">
        <div class="ti-head">
          <span class="nv-day">${d.getDate()}</span>
          <span class="hint">${d.getMonth() + 1}月 ${WEEK[d.getDay()]}</span>
          <span class="ti-price num ${cls(p)}">${fsign(p)}</span>
        </div>
        <p class="ti-note">${esc(String(r.text || '').replace(/\n+/g, ' ') || '（只记了心情）')}</p>
      </div>`;
  }).join('') : '<p class="empty">还没有记录</p>';

  const qList = quotes.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  const dayIdx = qList.length ? Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 86400000) % qList.length : 0;
  const qd = qList[dayIdx];
  $('#homeQuote').innerHTML = qd
    ? `<p class="q-text">${esc(qd.text)}</p><div class="q-foot"><span class="q-src">— ${esc(qd.source || '没记出处')}</span>${(qd.tags || []).map(t => `<i>${esc(t)}</i>`).join('')}</div>`
    : '<p class="empty" style="padding:14px 0">还没有语录，去「心得 → 大佬语录」加一条</p>';
}

/* ==========================================================
   渲染：交易
   ========================================================== */
/* 持仓卡里的一行：日期 + 买/卖 + 价格数量 + 盈亏 + 截图 */
function posTradeLine(t) {
  const d = parseKey(t.date);
  const day = `${d.getMonth() + 1}/${d.getDate()}`;
  const isT = t.side === 't';
  const main = isT
    ? `买 ${fn(t.buy.price)}×${t.buy.qty} / 卖 ${fn(t.sell.price)}×${t.sell.qty}`
    : `${fn(t.price)} × ${t.qty}`;
  const pnl = t.pnl != null ? `<span class="tl-pnl num ${cls(t.pnl)}">${fsign(t.pnl, 0)}</span>` : '';
  const shots = (t.shots || []).slice(0, 3);
  const shotHtml = shots.length
    ? `<span class="tl-shots">${shots.map(id => `<img src="${shotUrl(id)}" loading="lazy" decoding="async" data-view="${id}" alt="">`).join('')}</span>`
    : '';
  return `
    <button class="tl" data-trade="${t.id}">
      <span class="tl-day">${day}</span>
      <span class="badge ${isT ? 't' : t.side}">${sideText(t.side)}</span>
      <span class="tl-main num">${main}</span>
      ${pnl}
      ${shotHtml}
    </button>`;
}

function renderTrades() {
  $('#tradeSub').textContent = trades.length
    ? `共 ${trades.length} 笔 · 累计 ${fsign(totalPnl())}`
    : '还没有记录';

  const groups = {};
  trades.forEach(t => { (groups[t.date] = groups[t.date] || []).push(t); });
  const keys = Object.keys(groups).sort().reverse();

  $('#flowPane').innerHTML = keys.length ? keys.map(key => {
    const list = groups[key].slice().sort((a, b) => (a.time < b.time ? 1 : -1));
    const p = dayPnl(key);
    const dt = parseKey(key);
    const label = key === TODAY_KEY ? '今天' : `${dt.getMonth() + 1}月${dt.getDate()}日`;
    const cards = tGroups(list);
    const tCount = cards.filter(g => g.isT).length;
    return `
      <div class="day-hd">
        <span>${label} ${WEEK[dt.getDay()]} · ${list.length} 笔${tCount ? ` · ${tCount} 次 T` : ''}</span>
        <b class="num ${cls(p)}">${fsign(p)}</b>
      </div>
      <div class="reclist">${cards.map(tCard).join('')}</div>`;
  }).join('') : `<div class="card"><p class="empty">还没有交易记录<br><span class="hint">点右上角「＋ 记一笔」开始</span></p></div>`;

  const pos = computePositions(trades);
  const bad = oversoldStocks(trades);
  const warnHtml = bad.length
    ? `<div class="warn-row">${bad.map(b =>
        `<div><b>${esc(b.name)}</b> 卖出 ${b.sold} 股，但只记录了买入 ${b.held} 股 —— 可能漏记了之前的买入</div>`).join('')}</div>`
    : '';

  const posHtml = pos.length ? pos.map(p => {
    const key = p.code || p.name;
    const s = stockSummary(key);
    const thumb = s.lastShot
      ? `<img src="${shotUrl(s.lastShot)}" loading="lazy" decoding="async" alt="">`
      : `<span class="pi-av">${esc(p.name.slice(0, 1))}</span>`;
    const built = s.firstBuyDate ? s.firstBuyDate.replace(/-/g, '/') : '—';
    const lines = s.sorted.map(posTradeLine).join('');
    return `
      <article class="poscard">
        <button class="poscard-hd" data-stock="${esc(key)}">
          <span class="pi-thumb">${thumb}</span>
          <span class="pi-l">
            <b>${esc(p.name)} <span class="code">${esc(p.code || '')}</span></b>
            <span>${p.qty} 股 · 成本 ${fn(p.cost)} · 占用 ${fn(p.cost * p.qty, 0)}</span>
          </span>
          <span class="pi-r">
            <b class="num ${s.sells.length ? cls(s.pnl) : ''}">${s.sells.length ? fsign(s.pnl, 0) : '—'}</b>
            <span>已实现</span>
          </span>
          <span class="chev">›</span>
        </button>
        <div class="poscard-meta">
          <span>建仓 ${built}</span>
          <span>建仓价 ${s.firstBuy != null ? fn(s.firstBuy) : '—'}</span>
          <span>共 ${s.list.length} 笔${s.tCount ? ` · T×${s.tCount}` : ''}</span>
        </div>
        <div class="poscard-trades">${lines}</div>
      </article>`;
  }).join('') : '<p class="empty">当前空仓</p>';

  $('#posDetail').innerHTML = warnHtml + posHtml;

  $('#stCount').textContent = pos.length;
  $('#stCost').textContent = fn(pos.reduce((s, p) => s + p.cost * p.qty, 0), 0);
  const tp = totalPnl();
  $('#stPnl').textContent = fsign(tp, 0);
  $('#stPnl').className = 'num ' + cls(tp);

  renderStockPane();
}

/* 一只票的汇总：笔数、胜率、做 T 次数、截图、最近一笔 */
function stockSummary(key) {
  const list = trades.filter(t => (t.code || t.name) === key);
  const legs = expandLegs(list);
  const buys = legs.filter(t => t.side === 'buy');
  const sells = legs.filter(t => t.side === 'sell');
  const pnl = list.reduce((s, t) => s + (t.pnl || 0), 0);
  const wins = sells.filter(t => (t.pnl || 0) > 0).length;
  const byDay = new Map();
  legs.forEach(t => {
    const d = byDay.get(t.date) || { b: 0, s: 0 };
    if (t.side === 'buy') d.b++; else d.s++;
    byDay.set(t.date, d);
  });
  const tCount = Array.from(byDay.values()).filter(d => d.b && d.s).length;
  const shots = [...new Set(list.flatMap(t => t.shots || []))];
  const sorted = list.slice().sort((a, b) => ((a.date + a.time) < (b.date + b.time) ? 1 : -1));
  const firstBuyLeg = legs.filter(t => t.side === 'buy').sort(byTime)[0] || null;
  const lastShotRec = sorted.find(t => (t.shots || []).length);
  return {
    key, list, buys, sells, pnl, wins,
    winRate: sells.length ? Math.round((wins / sells.length) * 100) : null,
    tCount, shots, days: byDay.size, last: sorted[0] || null, sorted,
    firstBuy: firstBuyLeg ? firstBuyLeg.price : null,
    firstBuyDate: firstBuyLeg ? firstBuyLeg.date : null,
    lastShot: lastShotRec ? lastShotRec.shots[lastShotRec.shots.length - 1] : null
  };
}

function stockGroups() {
  const map = new Map();
  trades.forEach(t => {
    const key = t.code || t.name;
    const g = map.get(key) || { key, name: t.name, code: t.code, list: [] };
    g.name = t.name;
    g.code = t.code;
    g.list.push(t);
    map.set(key, g);
  });
  return Array.from(map.values()).map(g => {
    g.list.sort((a, b) => ((a.date + a.time) < (b.date + b.time) ? 1 : -1));
    g.last = g.list[0].date;
    g.pnl = g.list.reduce((s, t) => s + (t.pnl || 0), 0);
    g.sells = g.list.filter(t => t.side === 'sell');
    g.wins = g.sells.filter(t => (t.pnl || 0) > 0).length;
    return g;
  }).sort((a, b) => (a.last < b.last ? 1 : -1));
}

function renderStockPane() {
  const groups = stockGroups();
  $('#stockList').innerHTML = groups.length ? groups.map(g => {
    const d = parseKey(g.last);
    return `
      <button class="row" data-stock="${esc(g.key)}">
        <span class="r-ic">${esc(g.name.slice(0, 1))}</span>
        <span class="r-main">
          <span class="r-title">${esc(g.name)} <span class="code">${esc(g.code || '')}</span></span>
          <span class="r-desc">${g.list.length} 笔 · 最近 ${d.getMonth() + 1}月${d.getDate()}日</span>
        </span>
        <span class="num ${cls(g.pnl)}">${fsign(g.pnl)}</span>
      </button>`;
  }).join('') : '<p class="empty" style="padding:20px">还没有交易记录</p>';
}

function openStock(key) {
  const g = stockGroups().find(x => x.key === key);
  if (!g) return;
  const s = stockSummary(key);
  const pos = computePositions(trades).find(p => (p.code || p.name) === key);
  $('#stockTitle').textContent = g.name;

  const winRate = s.winRate == null ? '—' : s.winRate + '%';
  const lastText = s.last
    ? `${parseKey(s.last.date).getMonth() + 1}月${parseKey(s.last.date).getDate()}日 ` +
      (s.last.side === 't'
        ? `做 T 买 ${fn(s.last.buy.price)} / 卖 ${fn(s.last.sell.price)}`
        : `${sideText(s.last.side)} ${fn(s.last.price)} × ${s.last.qty}`)
    : '—';

  const posHtml = pos
    ? `<div class="pos-brief">
         <div><b class="num">${pos.qty}</b><span>持仓股数</span></div>
         <div><b class="num">${fn(pos.cost)}</b><span>摊薄成本</span></div>
         <div><b class="num">${fn(pos.cost * pos.qty, 0)}</b><span>占用资金</span></div>
       </div>`
    : `<p class="hint" style="margin:12px 0 0">当前已清仓（累计已实现 ${fsign(s.pnl, 0)}）</p>`;

  const wall = s.shots.length
    ? `<div class="wall">${s.shots.slice(-6).reverse().map(id =>
        `<img src="${shotUrl(id)}" loading="lazy" decoding="async" data-view="${id}" alt="">`).join('')}
       </div>`
    : `<p class="hint" style="margin:12px 0 0">这只票还没有 K 线截图，记一笔时传几张就能在这里回看</p>`;

  $('#stockBody').innerHTML = `
    <div class="card stock-hero" style="margin:0">
      <div class="ti-head">
        <span class="ti-name" style="font-size:var(--fs-xl)">${esc(g.name)}</span>
        <span class="code">${esc(g.code || '')}</span>
        ${pos ? '<span class="tag-held">持仓中</span>' : ''}
      </div>
      <div class="stat-row" style="margin:12px 0 0">
        <div class="stat"><b class="num ${cls(s.pnl)}">${fsign(s.pnl, 0)}</b><span>累计盈亏</span></div>
        <div class="stat"><b class="num">${winRate}</b><span>卖出胜率</span></div>
        <div class="stat"><b class="num">${s.tCount ? 'T×' + s.tCount : '0'}</b><span>做 T 次数</span></div>
      </div>
      ${posHtml}
    </div>

    <div class="card">
      <div class="card-hd"><h2>K 线截图</h2><span class="hint">${s.shots.length} 张 · 点开看大图</span></div>
      ${wall}
    </div>

    <div class="card">
      <div class="card-hd"><h2>交易概况</h2><span class="hint">按买卖单推算</span></div>
      <div class="kv">
        <div><span>交易笔数</span><b class="num">${s.list.length} 笔（买 ${s.buys.length} / 卖 ${s.sells.length}）</b></div>
        <div><span>交易日数</span><b class="num">${s.days} 天</b></div>
        <div><span>最近一笔</span><b class="num">${esc(lastText)}</b></div>
      </div>
    </div>

    <div class="card-hd" style="padding:2px 2px 8px">
      <h2 style="margin:0;font-size:var(--fs-lg);font-weight:600">买卖与心得</h2>
      <span class="hint">共 ${g.list.length} 条</span>
    </div>
    <div class="reclist">${g.list.map(t => recItem(t, { showDate: true })).join('')}</div>`;
  openSheet('stock');
}

/* ==========================================================
   渲染：心得
   ========================================================== */
function renderCalendar() {
  const y = ui.calMonth.getFullYear();
  const m = ui.calMonth.getMonth();
  $('#calTitle').textContent = `${y}年${m + 1}月`;

  const first = new Date(y, m, 1).getDay();
  const days = new Date(y, m + 1, 0).getDate();
  let html = '';
  for (let i = 0; i < first; i++) html += '<button class="cal-cell blank" disabled></button>';
  for (let d = 1; d <= days; d++) {
    const key = `${y}-${pad(m + 1)}-${pad(d)}`;
    const has = !!reviews[key];
    const p = dayPnl(key);
    const c = ['cal-cell'];
    if (has) c.push('has');
    if (p > 0) c.push('win');
    else if (p < 0) c.push('loss');
    if (key === TODAY_KEY) c.push('today');
    html += `<button class="${c.join(' ')}" data-day="${key}">${d}${has ? '<i class="dot"></i>' : ''}</button>`;
  }
  $('#calGrid').innerHTML = html;

  const prefix = `${y}-${pad(m + 1)}`;
  const keys = Object.keys(reviews).filter(k => k.startsWith(prefix));
  const tradeDays = Array.from(new Set(trades.map(t => t.date).filter(d => d.startsWith(prefix))));
  const pnl = tradeDays.reduce((s, k) => s + dayPnl(k), 0);
  const wins = tradeDays.filter(k => dayPnl(k) > 0).length;
  $('#calDays').textContent = keys.length;
  $('#calPnl').textContent = fsign(pnl, 0);
  $('#calPnl').className = 'num ' + cls(pnl);
  $('#calWin').textContent = tradeDays.length ? Math.round((wins / tradeDays.length) * 100) + '%' : '—';
}

function renderNoteList() {
  const q = ui.query.trim().toLowerCase();
  let keys = Object.keys(reviews).sort().reverse();
  if (q) {
    keys = keys.filter(key => {
      const r = reviews[key];
      const hay = [r.text, r.plan, ...(r.checks || [])].join(' ').toLowerCase();
      const names = trades.filter(t => t.date === key).map(t => `${t.name} ${t.code || ''} ${t.note || ''}`).join(' ').toLowerCase();
      return hay.includes(q) || names.includes(q);
    });
  }

  const total = Object.keys(reviews).length;
  $('#noteSub').textContent = `${total} 篇 · ${quotes.length} 条语录 · 连续 ${streak()} 天`;
  $('#listTitle').textContent = q ? '搜索结果' : '全部记录';
  $('#listCount').textContent = q ? `${keys.length} 条匹配` : `共 ${keys.length} 天`;

  $('#noteList').innerHTML = keys.length ? keys.map(key => {
    const r = reviews[key];
    const d = parseKey(key);
    const p = dayPnl(key);
    const n = dayCount(key);
    const shots = (r.shots || []).length + trades.filter(t => t.date === key).reduce((s, t) => s + (t.shots || []).length, 0);
    return `
      <div class="nv" data-note="${key}" role="button" tabindex="0">
        <div class="nv-hd">
          <span class="nv-day">${d.getDate()}</span>
          <span>${d.getMonth() + 1}月 ${WEEK[d.getDay()]}</span>
          <span class="nv-score">${'★'.repeat(r.star || 0)}</span>
          <span class="num ${cls(p)}" style="margin-left:auto">${fsign(p)}</span>
        </div>
        <p>${esc(String(r.text || '（只记了心情，没写字）'))}</p>
        <div class="nv-ft">
          ${n ? `<span>${n} 笔交易</span>` : ''}
          ${shots ? `<span>· ${shots} 张图</span>` : ''}
          ${r.plan ? `<span style="margin-left:auto">明日：${esc(r.plan)}</span>` : ''}
        </div>
      </div>`;
  }).join('') : `<div class="card"><p class="empty">${q ? '没找到匹配的记录' : '还没有心得<br><span class="hint">点日历上的今天开始写</span>'}</p></div>`;
}

/* ==========================================================
   渲染：语录
   ========================================================== */
function renderTagFilter() {
  const tags = Array.from(new Set(quotes.flatMap(x => x.tags || [])));
  $('#tagFilter').innerHTML =
    `<button class="chip ${ui.qtag ? '' : 'on'}" data-qtag="">全部</button>` +
    tags.map(t => `<button class="chip ${ui.qtag === t ? 'on' : ''}" data-qtag="${esc(t)}">${esc(t)}</button>`).join('');
}

function renderQuotes() {
  const q = ui.query.trim().toLowerCase();
  let list = quotes.slice();
  if (q) list = list.filter(x => `${x.text} ${x.source || ''} ${(x.tags || []).join(' ')}`.toLowerCase().includes(q));
  if (ui.qtag) list = list.filter(x => (x.tags || []).includes(ui.qtag));
  list.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (a.date < b.date ? 1 : -1));

  $('#quoteCount').textContent = `${quotes.length} 条`;
  renderTagFilter();

  $('#quoteList').innerHTML = list.length ? list.map(r => `
    <div class="quote ${r.pinned ? 'pinned' : ''}" data-quote="${r.id}" role="button" tabindex="0">
      <p class="q-text">${esc(r.text)}</p>
      <div class="q-foot">
        <span class="q-src">— ${esc(r.source || '没记出处')}</span>
        ${(r.tags || []).map(t => `<i>${esc(t)}</i>`).join('')}
        <button class="q-pin ${r.pinned ? 'on' : ''}" data-pin="${r.id}" aria-label="置顶">★</button>
      </div>
    </div>`).join('')
    : `<div class="card"><p class="empty">${quotes.length ? '没有匹配的语录' : '还没有语录<br><span class="hint">点右上角「＋ 加一条」</span>'}</p></div>`;
}

function setNoteTab(name) {
  ui.noteTab = name;
  $$('#noteSeg button').forEach(b => b.classList.toggle('on', b.dataset.ntab === name));
  $('#minePane').hidden = name !== 'mine';
  $('#quotePane').hidden = name !== 'quotes';
  $('#notesFoot').textContent = name === 'mine' ? '点任意一天，补写那天的记录' : '语录存在本机，随时可以改';
}

/* ==========================================================
   渲染：我的
   ========================================================== */
function renderMe() {
  const shotCount = trades.reduce((s, t) => s + (t.shots || []).length, 0)
    + Object.keys(reviews).reduce((s, k) => s + (reviews[k].shots || []).length, 0);

  const dates = trades.map(t => t.date).concat(Object.keys(reviews)).sort();
  const since = dates.length ? parseKey(dates[0]) : null;

  $('#meTrades').textContent = trades.length;
  $('#meShots').textContent = shotCount;
  $('#meSize').textContent = imgBytes ? (imgBytes / 1048576).toFixed(1) + 'M' : '—';
  $('#meSince').textContent = since
    ? `自 ${since.getFullYear()} 年 ${since.getMonth() + 1} 月开始记录 · 连续 ${streak()} 天`
    : '还没有记录，从今天开始吧';

  let exportText = '还没导出过，建议先做一次';
  if (settings.lastExport) {
    const d = new Date(settings.lastExport);
    const days = Math.floor((Date.now() - d.getTime()) / 86400000);
    exportText = `上次：${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (days >= 14) exportText += `（${days} 天前，该备份了）`;
  }
  const el = $('#lastExportText');
  el.textContent = exportText;
  el.style.color = settings.lastExport && (Date.now() - new Date(settings.lastExport).getTime()) < 14 * 86400000
    ? '' : 'var(--star)';
}

const dirtyView = { home: true, trades: true, notes: true, me: true };

function renderActiveView() {
  const active = $('.view.is-active');
  if (!active) return;
  const name = active.dataset.view;
  if (!dirtyView[name]) return;
  if (name === 'home') renderHome();
  else if (name === 'trades') renderTrades();
  else if (name === 'notes') { renderCalendar(); renderNoteList(); renderQuotes(); }
  else if (name === 'me') renderMe();
  dirtyView[name] = false;
}

/* 只渲染当前看得见的那一页，其余标记为"脏"，切过去再渲染 —— 一次保存不用重画四个页面 */
function renderAll() {
  dirtyView.home = true;
  dirtyView.trades = true;
  dirtyView.notes = true;
  dirtyView.me = true;
  renderActiveView();
}

function markDirty(name) {
  if (name in dirtyView) dirtyView[name] = true;
}

/* ==========================================================
   设置
   ========================================================== */
function applySettings() {
  const theme = settings.theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.updown = settings.updown === 'intl' ? 'intl' : 'cn';
  const zoom = [0.94, 1, 1.1];
  const zi = settings.zoom <= 0.97 ? 0 : settings.zoom >= 1.05 ? 2 : 1;
  document.documentElement.style.setProperty('--zoom', String(zoom[zi]));

  const swTheme = $('#swTheme');
  swTheme.classList.toggle('on', theme === 'dark');
  swTheme.setAttribute('aria-checked', String(theme === 'dark'));

  const swUpdown = $('#swUpdown');
  swUpdown.classList.toggle('on', settings.updown !== 'intl');
  swUpdown.setAttribute('aria-checked', String(settings.updown !== 'intl'));

  $('#fsRange').value = zi;
  $('#fsLabel').textContent = ['小', '标准', '大'][zi];

  // 心得正文单独一档字号，不影响其它界面
  const noteSteps = [0.86, 1, 1.14, 1.3];
  let ni = Math.round(Number(settings.noteZoom));
  if (!Number.isFinite(ni)) ni = 1;
  ni = Math.min(3, Math.max(0, ni));
  document.documentElement.style.setProperty('--note-scale', String(noteSteps[ni]));
  const nr = $('#noteRange');
  if (nr) nr.value = String(ni);
  const nl = $('#noteLabel');
  if (nl) nl.textContent = ['小', '标准', '大', '特大'][ni] + `（${Math.round(noteSteps[ni] * 100)}%）`;

  // 列表图片显示：宽度、高度、填充方式三个独立设置
  const boxW = Math.min(100, Math.max(50, Math.round(Number(settings.boxW) || 100)));
  const boxH = Math.min(250, Math.max(50, Math.round(Number(settings.boxH) || 150)));
  const fit = settings.fit === 'contain' ? 'contain' : 'cover';
  document.documentElement.style.setProperty('--rec-w', boxW + '%');
  document.documentElement.style.setProperty('--rec-ratio', (100 / boxH).toFixed(4));
  document.documentElement.style.setProperty('--rec-fit', fit);

  const wr = $('#wRange');
  if (wr) wr.value = String(boxW);
  const wl = $('#wLabel');
  if (wl) wl.textContent = boxW >= 100 ? '100%（满手机宽）' : `${boxW}%（两边留白）`;

  const hr = $('#hRange');
  if (hr) hr.value = String(boxH);
  const hl = $('#hLabel');
  if (hl) hl.textContent = `${boxH}%（高 = ${(boxH / 100).toFixed(2)} × 宽）`;

  const fl = $('#fitLabel');
  if (fl) fl.textContent = fit === 'contain' ? '完整（整张缩进框里）' : '裁切（铺满，只显示一部分）';
  $$('#fitSeg button').forEach(b => b.classList.toggle('on', b.dataset.fit === fit));

  const meta = $('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#f2f4f8' : '#0f1218');
}

/* ==========================================================
   弹层 / 提示
   ========================================================== */
function openSheet(name) {
  const el = document.getElementById('sheet-' + name);
  if (!el) return;
  ui.sheet = name;
  $('#overlay').classList.add('show');
  el.classList.add('is-open');
  el.setAttribute('aria-hidden', 'false');
}

function closeSheet() {
  $('#overlay').classList.remove('show');
  $$('.sheet.is-open').forEach(s => {
    s.classList.remove('is-open');
    s.setAttribute('aria-hidden', 'true');
  });
  ui.sheet = null;
}

/* ---- 看大图：双指 / 双击 / 滚轮缩放 ---- */
const zoom = { scale: 1, tx: 0, ty: 0 };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function applyZoom() {
  const img = $('#viewerImg');
  img.style.transform = `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`;
  if (zoom.scale <= 1.02) img.style.opacity = '';
}

function clampPan() {
  const maxX = (zoom.scale - 1) * window.innerWidth / 2;
  const maxY = (zoom.scale - 1) * window.innerHeight / 2;
  zoom.tx = clamp(zoom.tx, -maxX, maxX);
  zoom.ty = clamp(zoom.ty, -maxY, maxY);
}

function resetZoom() {
  zoom.scale = 1;
  zoom.tx = 0;
  zoom.ty = 0;
  applyZoom();
}

async function openViewer(id) {
  if (!id) return;
  const url = (await getFullUrl(id)) || thumbUrls.get(id);
  if (!url) {
    toast('这张图不见了');
    return;
  }
  $('#viewerImg').src = url;
  resetZoom();
  $('#viewer').classList.add('show');
  $('#viewer').setAttribute('aria-hidden', 'false');
}

function closeViewer() {
  const img = $('#viewerImg');
  img.style.transition = '';
  img.style.opacity = '';
  $('#viewer').classList.remove('show');
  $('#viewer').setAttribute('aria-hidden', 'true');
  resetZoom();
}

/* ---- 裁剪 ---- */
const cropState = {
  open: false, who: null, index: -1, oldId: null,
  imgEl: null, natW: 0, natH: 0, dispW: 0, dispH: 0,
  box: { x: 0, y: 0, w: 0, h: 0 }, drag: null
};

function paintCropBox() {
  const b = cropState.box;
  const el = $('#cropBox');
  el.style.left = b.x + 'px';
  el.style.top = b.y + 'px';
  el.style.width = b.w + 'px';
  el.style.height = b.h + 'px';

  const W = cropState.dispW;
  const H = cropState.dispH;
  const set = (id, x, y, w, h) => {
    const n = document.getElementById(id);
    if (!n) return;
    n.style.left = Math.max(0, x) + 'px';
    n.style.top = Math.max(0, y) + 'px';
    n.style.width = Math.max(0, w) + 'px';
    n.style.height = Math.max(0, h) + 'px';
  };
  set('shTop', 0, 0, W, b.y);
  set('shBottom', 0, b.y + b.h, W, H - b.y - b.h);
  set('shLeft', 0, b.y, b.x, b.h);
  set('shRight', b.x + b.w, b.y, W - b.x - b.w, b.h);
}

function layoutCropper() {
  const body = $('.crop-body');
  const stage = $('#cropStage');
  const bw = body.clientWidth || window.innerWidth;
  const bh = body.clientHeight || Math.round(window.innerHeight * 0.62);
  const availW = Math.max(120, bw - 24);
  const availH = Math.max(120, bh - 12);
  const scale = Math.min(availW / cropState.natW, availH / cropState.natH);
  const w = Math.max(60, Math.round(cropState.natW * scale));
  const h = Math.max(60, Math.round(cropState.natH * scale));
  cropState.dispW = w;
  cropState.dispH = h;
  stage.style.width = w + 'px';
  stage.style.height = h + 'px';

  // 初始框留一圈边距，这样一眼能看出"这是个选区"，而不是整张图
  const inset = 0.06;
  cropState.box = {
    x: Math.round(w * inset),
    y: Math.round(h * inset),
    w: Math.round(w * (1 - inset * 2)),
    h: Math.round(h * (1 - inset * 2))
  };
  paintCropBox();
}

async function openCropper(index, who) {
  const arr = who === 'draft' ? ui.draftShots : ui.reviewShots;
  const id = arr[index];
  if (!id) return;

  showBusy('准备裁剪…');
  try {
    // 裁剪要用原图，不能用缩略图，否则越裁越糊
    const url = (await getFullUrl(id)) || shotUrl(id);
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('这张图读不出来'));
      im.src = url;
    });

    cropState.open = true;
    cropState.who = who;
    cropState.index = index;
    cropState.oldId = id;
    cropState.imgEl = img;
    cropState.natW = img.naturalWidth || 1;
    cropState.natH = img.naturalHeight || 1;
    $('#cropImg').src = url;
    $('#cropper').hidden = false;
    requestAnimationFrame(layoutCropper);
  } catch (e) {
    toast(e.message || '这张图读不出来');
  } finally {
    hideBusy();
  }
}

function closeCropper() {
  $('#cropper').hidden = true;
  cropState.open = false;
  cropState.imgEl = null;
  cropState.drag = null;
}

async function applyCrop() {
  if (!cropState.open) return;
  const b = cropState.box;
  const k = cropState.natW / cropState.dispW;
  const sx = Math.max(0, Math.round(b.x * k));
  const sy = Math.max(0, Math.round(b.y * k));
  const sw = Math.min(cropState.natW - sx, Math.max(8, Math.round(b.w * k)));
  const sh = Math.min(cropState.natH - sy, Math.max(8, Math.round(b.h * k)));

  showBusy('正在裁剪…');
  await new Promise(r => setTimeout(r, 20));

  const cv = document.createElement('canvas');
  cv.width = sw;
  cv.height = sh;
  const ctx = cv.getContext('2d');
  ctx.drawImage(cropState.imgEl, sx, sy, sw, sh, 0, 0, sw, sh);

  const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.88));
  if (!blob) {
    hideBusy();
    return toast('裁剪失败，换张图试试');
  }

  const t = await Store.thumbFromCanvas(cv);
  const thumb = t.blob;
  const id = Store.newId();
  await Store.put('img', {
    id, blob, bytes: blob.size,
    thumb, thumbBytes: thumb.size, thumbW: t.w, thumbH: t.h, thumbsV: 3,
    at: Date.now()
  });
  thumbUrls.set(id, URL.createObjectURL(thumb));
  fullUrls.set(id, URL.createObjectURL(blob));
  imgSizes.set(id, blob.size + thumb.size);
  imgBytes += blob.size + thumb.size;

  const arr = cropState.who === 'draft' ? ui.draftShots : ui.reviewShots;
  arr[cropState.index] = id;
  const sel = cropState.who === 'draft' ? '#fShots' : '#rShots';
  hideBusy();
  closeCropper();
  renderShots(sel, arr, cropState.who);
  toast('已裁剪，记得点保存');
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* 把高频操作合并到一帧里，拖滑块/打字时不会每次事件都重排一遍 */
function rafBatch(fn) {
  let scheduled = false;
  let args = null;
  return function (...a) {
    args = a;
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      fn.apply(null, args);
    });
  };
}

const applySettingsRaf = rafBatch(() => applySettings());
const renderSearchRaf = rafBatch(() => { renderNoteList(); renderQuotes(); });

let busyCancelled = false;

function showBusy(text, cancellable) {
  busyCancelled = false;
  $('#busyText').textContent = text || '处理中…';
  const btn = $('#busyCancel');
  if (btn) btn.hidden = !cancellable;
  $('#busy').hidden = false;
}

function setBusyText(text) {
  $('#busyText').textContent = text;
}

function hideBusy() {
  $('#busy').hidden = true;
}

function showFatal(msg) {
  const el = $('#fatal');
  if (!el) return;
  el.hidden = false;
  el.textContent = msg;
}

/* ==========================================================
   交易表单
   ========================================================== */
/* 买 / 卖 / 做 T 三种模式切换时，显示对应的输入框 */
function syncSideFields() {
  const isT = ui.side === 't';
  const isSell = ui.side === 'sell';
  const pq = $('#priceQtyRow');
  const tf = $('#tFields');
  if (pq) pq.hidden = isT;
  if (tf) tf.hidden = !isT;
  $('#pnlField').hidden = !(isSell || isT);
  $('#fFee').placeholder = isT ? '留空自动算（两边各万2.5，最低5元）' : '留空自动算（万2.5，最低5元）';
}

function openTradeForm(trade) {
  ui.editingId = trade ? trade.id : null;
  ui.side = trade ? trade.side : 'buy';

  $('#tradeTitle').textContent = trade ? '编辑这笔' : '记一笔';
  $$('#sideSeg button').forEach(b => b.classList.toggle('on', b.dataset.side === ui.side));

  $('#fName').value = trade ? trade.name : '';
  $('#fCode').value = trade ? (trade.code || '') : '';
  $('#fDate').value = trade ? trade.date : TODAY_KEY;
  $('#fNote').value = trade ? trade.note : '';
  $('#fPnlHint').textContent = '';

  const isT = !!(trade && trade.side === 't' && trade.buy && trade.sell);
  if (isT) {
    $('#fBuyPrice').value = trade.buy.price;
    $('#fBuyQty').value = trade.buy.qty;
    $('#fSellPrice').value = trade.sell.price;
    $('#fSellQty').value = trade.sell.qty;
    $('#fPrice').value = '';
    $('#fQty').value = '';
    $('#fFee').value = +((trade.buy.fee || 0) + (trade.sell.fee || 0)).toFixed(2);
  } else {
    $('#fBuyPrice').value = '';
    $('#fBuyQty').value = '';
    $('#fSellPrice').value = '';
    $('#fSellQty').value = '';
    $('#fPrice').value = trade ? trade.price : '';
    $('#fQty').value = trade ? trade.qty : '';
    $('#fFee').value = trade ? trade.fee : '';
  }
  $('#fPnl').value = trade && trade.pnl != null ? trade.pnl : '';
  ui.pnlManual = !!(trade && trade.pnl != null);

  const reasons = trade ? (trade.reasons || []) : [];
  const mood = trade ? trade.mood : '';
  $$('[data-multi="reason"] .chip').forEach(c => c.classList.toggle('on', reasons.includes(c.dataset.val)));
  $$('[data-single="mood"] .chip').forEach(c => c.classList.toggle('on', c.dataset.val === mood));

  ui.draftShots = trade ? (trade.shots || []).slice() : [];
  renderShots('#fShots', ui.draftShots, 'draft');
  syncSideFields();
  updatePnlHint();
  openSheet('trade');
}

function updatePnlHint() {
  const hint = $('#fPnlHint');
  if (!hint) return;

  /* 做 T：一买一卖的差价，减掉两边手续费 */
  if (ui.side === 't') {
    const bp = parseFloat($('#fBuyPrice').value);
    const bq = parseInt($('#fBuyQty').value, 10);
    const sp = parseFloat($('#fSellPrice').value);
    const sq = parseInt($('#fSellQty').value, 10);
    if (bp > 0 && sp > 0 && bq > 0 && sq > 0) {
      const matched = Math.min(bq, sq);
      const feeRaw = parseFloat($('#fFee').value);
      const fee = Number.isFinite(feeRaw) ? feeRaw : +(calcFee(bp, bq) + calcFee(sp, sq)).toFixed(2);
      const est = (sp - bp) * matched - fee;
      hint.textContent = `价差 ${fn(sp - bp)} × ${matched} 股 − 手续费 ${fn(fee)} = ${fsign(est)}`;
      if (!ui.pnlManual) $('#fPnl').value = est.toFixed(2);
    } else {
      hint.textContent = '填上买入价/数量和卖出价/数量，自动算这次 T 赚多少';
    }
    return;
  }

  if (ui.side !== 'sell') {
    hint.textContent = '';
    return;
  }
  const code = $('#fCode').value.trim();
  const name = $('#fName').value.trim();
  const price = parseFloat($('#fPrice').value);
  const qty = parseInt($('#fQty').value, 10);
  const pos = computePositions(trades.filter(t => t.id !== ui.editingId))
    .find(p => (code && p.code === code) || (!code && p.name === name));
  if (pos && price > 0 && qty > 0) {
    const feeRaw = parseFloat($('#fFee').value);
    const fee = Number.isFinite(feeRaw) ? feeRaw : calcFee(price, qty);
    const est = (price - pos.cost) * qty - fee;
    hint.textContent = `按成本 ${fn(pos.cost)} 估算：${fsign(est)}（手续费 ${fn(fee)}）`;
    if (!ui.pnlManual) $('#fPnl').value = est.toFixed(2);
  } else {
    hint.textContent = '没有对应买入记录，直接填金额';
  }
}

/* 每敲一个字都重算一遍持仓会比较浪费，简单防抖一下 */
let pnlTimer = null;
function updatePnlHintSoon() {
  clearTimeout(pnlTimer);
  pnlTimer = setTimeout(updatePnlHint, 120);
}

async function saveTrade() {
  const name = $('#fName').value.trim();
  const code = $('#fCode').value.trim();
  if (!name) return toast('股票名称填一下');

  const reasons = $$('[data-multi="reason"] .chip.on').map(c => c.dataset.val);
  const moodEl = $('[data-single="mood"] .chip.on');
  const mood = moodEl ? moodEl.dataset.val : '';
  const date = $('#fDate').value || TODAY_KEY;
  const time = date === TODAY_KEY ? `${pad(now.getHours())}:${pad(now.getMinutes())}` : '12:00';
  const pnlRaw = parseFloat($('#fPnl').value);

  let data;
  if (ui.side === 't') {
    const bp = parseFloat($('#fBuyPrice').value);
    const bq = parseInt($('#fBuyQty').value, 10);
    const sp = parseFloat($('#fSellPrice').value);
    const sq = parseInt($('#fSellQty').value, 10);
    if (!(bp > 0)) return toast('T 买入价要大于 0');
    if (!(bq > 0)) return toast('T 买入数量要大于 0');
    if (!(sp > 0)) return toast('T 卖出价要大于 0');
    if (!(sq > 0)) return toast('T 卖出数量要大于 0');

    const autoB = calcFee(bp, bq);
    const autoS = calcFee(sp, sq);
    const feeRaw = parseFloat($('#fFee').value);
    const feeTotal = Number.isFinite(feeRaw) ? feeRaw : +(autoB + autoS).toFixed(2);
    const scale = (autoB + autoS) ? feeTotal / (autoB + autoS) : 0;
    const bFee = +(autoB * scale).toFixed(2);
    const sFee = +(feeTotal - bFee).toFixed(2);
    const matched = Math.min(bq, sq);
    const pnl = Number.isFinite(pnlRaw) ? pnlRaw : +((sp - bp) * matched - feeTotal).toFixed(2);

    data = {
      name, code, side: 't', date, time,
      buy: { price: bp, qty: bq, fee: bFee },
      sell: { price: sp, qty: sq, fee: sFee },
      pnl,
      note: $('#fNote').value.trim(),
      reasons, mood,
      shots: ui.draftShots.slice()
    };
  } else {
    const price = parseFloat($('#fPrice').value);
    const qty = parseInt($('#fQty').value, 10);
    if (!(price > 0)) return toast('成交价要大于 0');
    if (!(qty > 0)) return toast('数量要大于 0');

    const feeRaw = parseFloat($('#fFee').value);
    const fee = Number.isFinite(feeRaw) ? feeRaw : calcFee(price, qty);

    data = {
      name, code, side: ui.side, price, qty, fee, date, time,
      pnl: ui.side === 'sell' && Number.isFinite(pnlRaw) ? pnlRaw : null,
      note: $('#fNote').value.trim(),
      reasons, mood,
      shots: ui.draftShots.slice()
    };
  }

  if (ui.editingId) {
    const i = trades.findIndex(x => x.id === ui.editingId);
    if (i >= 0) trades[i] = { ...data, id: trades[i].id };
    toast('已保存修改');
  } else {
    trades.unshift({ id: 'n' + Date.now(), ...data });
    toast(`已记录：${sideFull(ui.side)} ${name}`);
  }

  closeSheet();
  renderAll();
  scheduleSave();
  gcImages();
}

/* ==========================================================
   每日心得
   ========================================================== */
function paintStars() {
  $$('#stars button').forEach(b => b.classList.toggle('on', Number(b.dataset.star) <= ui.star));
}

function renderChecks(key) {
  const rv = reviews[key] || {};
  const list = trades.filter(t => t.date === key);
  const label = t => (t.side === 't'
    ? `做 T ${esc(t.name)} 买 ${fn(t.buy.price)} × ${t.buy.qty} / 卖 ${fn(t.sell.price)} × ${t.sell.qty}`
    : `${sideFull(t.side)} ${esc(t.name)} ${fn(t.price)} × ${t.qty}`);
  $('#revTrades').innerHTML = list.length
    ? list.map(t => `
        <label class="ck">
          <input type="checkbox" data-ck="${t.id}" ${(rv.checks || []).includes(t.id) ? 'checked' : ''}>
          <span class="ck-name">${label(t)}</span>
          <span class="num ${t.pnl != null ? cls(t.pnl) : ''}">${t.pnl != null ? fsign(t.pnl) : ''}</span>
        </label>`).join('')
    : '<p class="empty">这天没有交易记录</p>';
}

function openNoteFor(key) {
  ui.noteDate = key;
  const d = parseKey(key);
  const rv = reviews[key] || {};

  $('#revDate').textContent = `${d.getMonth() + 1}月${d.getDate()}日 心得`;
  ui.star = rv.star || 4;
  paintStars();
  $('#rPlan').value = rv.plan || '';
  $('#rText').value = rv.text || '';
  ui.reviewShots = (rv.shots || []).slice();
  renderShots('#rShots', ui.reviewShots, 'review');
  renderChecks(key);
  openSheet('note');
}

function saveNote() {
  const key = ui.noteDate;
  const rv = reviews[key] || {};
  rv.star = ui.star;
  rv.plan = $('#rPlan').value.trim();
  rv.text = $('#rText').value.trim();
  rv.checks = $$('#revTrades input[type="checkbox"]:checked').map(c => c.dataset.ck);
  rv.shots = ui.reviewShots.slice();
  reviews[key] = rv;

  closeSheet();
  renderAll();
  scheduleSave();
  gcImages();
  const d = parseKey(key);
  toast(`${d.getMonth() + 1}月${d.getDate()}日 已保存`);
}

/* ==========================================================
   交易详情
   ========================================================== */
function openDetail(id) {
  const t = trades.find(x => x.id === id);
  if (!t) return;
  ui.editingId = t.id;

  let badge = `<span class="badge ${t.side}">${sideText(t.side)}</span>`;
  let rows;
  if (t.side === 't' && t.buy && t.sell) {
    const fee = (t.buy.fee || 0) + (t.sell.fee || 0);
    const diff = t.sell.price - t.buy.price;
    badge = '<span class="badge t">T</span>';
    rows = [
      ['类型', '做 T（同一天一买一卖）'],
      ['时间', `${t.date} ${t.time}`],
      ['T 买', `${fn(t.buy.price)} × ${t.buy.qty}`],
      ['T 卖', `${fn(t.sell.price)} × ${t.sell.qty}`],
      ['价差', `${diff >= 0 ? '+' : ''}${diff.toFixed(2)} 元/股`],
      ['买入金额', fn(t.buy.price * t.buy.qty)],
      ['卖出金额', fn(t.sell.price * t.sell.qty)],
      ['手续费', fn(fee)],
      ['本次盈亏', t.pnl == null ? '—' : fsign(t.pnl)],
      ['理由', (t.reasons || []).length ? t.reasons.join('、') : '—'],
      ['心态', t.mood || '—']
    ];
  } else {
    rows = [
      ['方向', sideFull(t.side)],
      ['时间', `${t.date} ${t.time}`],
      ['成交价', fn(t.price)],
      ['数量', `${t.qty} 股`],
      ['成交金额', fn(t.price * t.qty)],
      ['手续费', fn(t.fee)],
      ['本次盈亏', t.pnl == null ? '—' : fsign(t.pnl)],
      ['理由', (t.reasons || []).length ? t.reasons.join('、') : '—'],
      ['心态', t.mood || '—']
    ];
  }

  const shots = t.shots || [];
  $('#detailBody').innerHTML = `
    ${shots.length ? `<div class="detail-shots">${shots.map(s => `<img src="${shotUrl(s)}" loading="lazy" decoding="async" data-view="${s}" alt="">`).join('')}</div>` : ''}
    <div class="rec-meta">
      ${badge}
      <span class="rec-name" style="font-size:var(--fs-xl)">${esc(t.name)}</span>
      <span class="code">${esc(t.code || '')}</span>
      ${t.pnl != null ? `<span class="rec-pnl num ${cls(t.pnl)}">${fsign(t.pnl)}</span>` : ''}
    </div>
    <div class="detail-note">${t.note ? esc(t.note) : '（这笔没写心得）'}</div>
    <div class="dl">${rows.map(([k, v]) => `<div class="dl-row"><span>${k}</span><b class="${k === '本次盈亏' ? cls(t.pnl) : ''}">${v}</b></div>`).join('')}</div>
    <button class="btn btn-ghost" data-stock="${esc(t.code || t.name)}">看这只票的全部记录</button>
    <button class="btn btn-ghost" data-del="${t.id}" style="color:var(--danger)">删除这笔记录</button>`;
  openSheet('detail');
}

function deleteTrade(id) {
  const t = trades.find(x => x.id === id);
  if (!t) return;
  const what = t.side === 't'
    ? `做 T ${t.name}（买 ${fn(t.buy.price)} × ${t.buy.qty} / 卖 ${fn(t.sell.price)} × ${t.sell.qty}）`
    : `${t.name} ${fn(t.price)} × ${t.qty}`;
  if (!confirm(`删除「${what}」这笔记录？`)) return;
  trades = trades.filter(x => x.id !== id);
  closeSheet();
  renderAll();
  scheduleSave();
  gcImages();
  toast('已删除');
}

/* ==========================================================
   语录
   ========================================================== */
function pinQuoteBtn(on) {
  $('#qPin').classList.toggle('on', on);
  $('#qPin').setAttribute('aria-checked', String(on));
}

function openQuoteForm(r) {
  ui.editingQuote = r ? r.id : null;
  $('#quoteTitle').textContent = r ? '编辑语录' : '加一条语录';
  $('#qText').value = r ? r.text : '';
  $('#qSource').value = r ? (r.source || '') : '';
  const tags = r ? (r.tags || []) : [];
  $$('[data-multi="qtag"] .chip').forEach(c => c.classList.toggle('on', tags.includes(c.dataset.val)));
  pinQuoteBtn(!!(r && r.pinned));
  $('#delQuote').style.display = r ? '' : 'none';
  openSheet('quote');
}

function saveQuote() {
  const text = $('#qText').value.trim();
  if (!text) return toast('先把语录抄进去');
  const tags = $$('[data-multi="qtag"] .chip.on').map(c => c.dataset.val);
  const pinned = $('#qPin').classList.contains('on');
  const source = $('#qSource').value.trim();

  if (ui.editingQuote) {
    const r = quotes.find(x => x.id === ui.editingQuote);
    if (r) Object.assign(r, { text, source, tags, pinned });
    toast('已保存修改');
  } else {
    quotes.unshift({ id: 'q' + Date.now(), text, source, tags, pinned, date: TODAY_KEY });
    toast('语录已收录');
  }
  closeSheet();
  renderAll();
  scheduleSave();
}

function deleteQuote() {
  const i = quotes.findIndex(x => x.id === ui.editingQuote);
  if (i < 0) return;
  if (!confirm('删除这条语录？')) return;
  quotes.splice(i, 1);
  closeSheet();
  renderAll();
  scheduleSave();
  toast('已删除');
}

function togglePin(id) {
  const r = quotes.find(x => x.id === id);
  if (!r) return;
  r.pinned = !r.pinned;
  markDirty('notes');
  markDirty('home');
  renderActiveView();
  scheduleSave();
  toast(r.pinned ? '已置顶' : '已取消置顶');
}

/* ==========================================================
   备份：导出 / 导入 / 清空
   ========================================================== */
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function exportBackup() {
  const btn = $('#exportBtn');
  if (btn.disabled) return;
  btn.disabled = true;
  toast('正在打包，图多的话要等一会儿…');
  try {
    const ids = new Set();
    trades.forEach(t => (t.shots || []).forEach(id => ids.add(id)));
    Object.keys(reviews).forEach(k => (reviews[k].shots || []).forEach(id => ids.add(id)));

    const files = [{
      name: 'data.json',
      data: new TextEncoder().encode(JSON.stringify(snapshot(), null, 1))
    }];

    let missing = 0;
    for (const id of ids) {
      const rec = await Store.get('img', id);
      if (!rec || !rec.blob) { missing++; continue; }
      const buf = new Uint8Array(await rec.blob.arrayBuffer());
      files.push({ name: `images/${id}.jpg`, data: buf });
      if (rec.thumb) {
        const tb = new Uint8Array(await rec.thumb.arrayBuffer());
        files.push({ name: `thumbs/${id}.jpg`, data: tb });
      }
    }

    const bytes = TinyZip.build(files);
    const blob = new Blob([bytes], { type: 'application/zip' });
    downloadBlob(blob, `交易手记-备份-${TODAY_KEY}.zip`);

    settings.lastExport = new Date().toISOString();
    await saveNow();
    markDirty('me');
    renderActiveView();
    toast(`已导出 ${(blob.size / 1048576).toFixed(1)}MB${missing ? '，' + missing + ' 张图缺失' : ''}`);
  } catch (e) {
    toast('导出失败：' + (e.message || e));
  } finally {
    btn.disabled = false;
  }
}

async function importBackup(file) {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const map = TinyZip.parse(bytes);
    const raw = map.get('data.json');
    if (!raw) throw new Error('备份文件里没有 data.json，可能不是本应用导出的');

    const data = JSON.parse(new TextDecoder().decode(raw));
    const tradeCount = Array.isArray(data.trades) ? data.trades.length : 0;
    const noteCount = data.reviews ? Object.keys(data.reviews).length : 0;
    if (!confirm(`导入后会用备份里的 ${tradeCount} 笔交易、${noteCount} 天心得覆盖当前全部数据，确定？`)) return;

    toast('正在导入…');
    await Store.clear('kv');
    await Store.clear('img');
    thumbUrls.forEach(u => URL.revokeObjectURL(u));
    thumbUrls.clear();
    fullUrls.forEach(u => URL.revokeObjectURL(u));
    fullUrls.clear();
    imgSizes.clear();
    imgBytes = 0;

    trades = Array.isArray(data.trades) ? data.trades : [];
    reviews = data.reviews && typeof data.reviews === 'object' ? data.reviews : {};
    quotes = Array.isArray(data.quotes) ? data.quotes : [];
    settings = Object.assign({ theme: 'dark', zoom: 1, updown: 'cn', noteZoom: 1, fit: 'cover', boxW: 100, boxH: 150, lastExport: '' }, data.settings || {});

    const items = [];
    const fullMap = new Map();
    for (const [name, buf] of map.entries()) {
      if (name.startsWith('images/') && name.endsWith('.jpg')) {
        fullMap.set(name.slice(7, -4), new Blob([buf], { type: 'image/jpeg' }));
      }
    }
    for (const [name, buf] of map.entries()) {
      if (!name.startsWith('thumbs/') || !name.endsWith('.jpg')) continue;
      const id = name.slice(7, -4);
      if (!fullMap.has(id)) continue;
      const thumb = new Blob([buf], { type: 'image/jpeg' });
      const blob = fullMap.get(id);
      items.push({ id, blob, bytes: blob.size, thumb, thumbBytes: thumb.size, thumbsV: 3, at: Date.now() });
      thumbUrls.set(id, URL.createObjectURL(thumb));
      imgSizes.set(id, blob.size + thumb.size);
      imgBytes += blob.size + thumb.size;
    }
    // 没有缩略图的老备份：现场补一张
    for (const [id, blob] of fullMap.entries()) {
      if (items.some(it => it.id === id)) continue;
      let thumb = null;
      try { thumb = await Store.makeThumb(blob); } catch (e) { /* 忽略 */ }
      items.push({ id, blob, bytes: blob.size, thumb, thumbBytes: thumb ? thumb.size : 0, thumbsV: 3, at: Date.now() });
      thumbUrls.set(id, URL.createObjectURL(thumb || blob));
      imgSizes.set(id, blob.size + (thumb ? thumb.size : 0));
      imgBytes += blob.size + (thumb ? thumb.size : 0);
    }
    if (items.length) await Store.putMany('img', items);

    await saveNow();
    applySettings();
    renderAll();
    toast(`导入完成：${trades.length} 笔交易、${items.length} 张图`);
  } catch (e) {
    toast('导入失败：' + (e.message || e));
  }
}

async function clearAll() {
  if (!confirm('清空全部交易、心得、语录和截图？建议先导出备份，这个操作不可撤销。')) return;
  if (!confirm('最后确认一次：真的要清空吗？')) return;
  await Store.clear('kv');
  await Store.clear('img');
  thumbUrls.forEach(u => URL.revokeObjectURL(u));
  thumbUrls.clear();
  fullUrls.forEach(u => URL.revokeObjectURL(u));
  fullUrls.clear();
  imgSizes.clear();
  imgBytes = 0;
  trades = [];
  reviews = {};
  quotes = [];
  ui.draftShots = [];
  ui.reviewShots = [];
  await saveNow();
  renderAll();
  toast('已清空');
}

/* ==========================================================
   视图切换
   ========================================================== */
function switchView(name) {
  const target = document.getElementById('view-' + name);
  if (!target) return;
  $$('.view').forEach(v => v.classList.toggle('is-active', v === target));
  $$('.tab').forEach(t => t.classList.toggle('on', t.dataset.go === name));
  const scroller = target.querySelector('.scroll');
  if (scroller) scroller.scrollTop = 0;
  renderActiveView();
}

/* ==========================================================
   事件
   ========================================================== */
function bindEvents() {
  $$('[data-go]').forEach(b => b.addEventListener('click', () => switchView(b.dataset.go)));

  $$('[data-sheet]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.sheet === 'trade') openTradeForm(null);
    if (b.dataset.sheet === 'note') openNoteFor(TODAY_KEY);
    if (b.dataset.sheet === 'quote') openQuoteForm(null);
  }));

  $('#overlay').addEventListener('click', closeSheet);
  $$('[data-close]').forEach(b => b.addEventListener('click', closeSheet));
  $('#viewerClose').addEventListener('click', closeViewer);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    closeViewer();
    closeSheet();
    closeCropper();
  });

  /* ---- 大图：双指缩放 / 拖动 / 下滑或横滑关闭 / 单击关闭 ---- */
  const vStage = $('#viewerStage');
  const vImg = $('#viewerImg');
  const pts = new Map();
  let pinchStart = 0;
  let pinchBase = 1;
  let dragStart = null;
  let dragging = false;
  let dragDx = 0;
  let dragDy = 0;
  let suppressClick = false;

  const setImgTransform = extra => {
    const dx = zoom.tx + (extra ? extra.dx : 0);
    const dy = zoom.ty + (extra ? extra.dy : 0);
    vImg.style.transform = `translate(${dx}px, ${dy}px) scale(${zoom.scale})`;
    if (extra && extra.fade != null) vImg.style.opacity = String(extra.fade);
  };

  const springBack = () => {
    vImg.style.transition = 'transform .2s cubic-bezier(.2, .8, .3, 1), opacity .2s';
    dragDx = 0;
    dragDy = 0;
    vImg.style.opacity = '';
    setImgTransform();
    setTimeout(() => { vImg.style.transition = ''; }, 220);
  };

  const dismissBy = (dx, dy) => {
    vImg.style.transition = 'transform .18s ease-out, opacity .18s ease-out';
    vImg.style.transform = `translate(${zoom.tx + dx * 2}px, ${zoom.ty + dy * 2}px) scale(.92)`;
    vImg.style.opacity = '0';
    setTimeout(closeViewer, 170);
  };

  vStage.addEventListener('pointerdown', e => {
    try { vStage.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    vImg.style.transition = 'none';
    if (pts.size === 2) {
      const [a, b] = Array.from(pts.values());
      pinchStart = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      pinchBase = zoom.scale;
      dragDx = 0;
      dragDy = 0;
    }
    if (pts.size === 1) {
      dragStart = { x: e.clientX, y: e.clientY, tx: zoom.tx, ty: zoom.ty };
      dragging = false;
      dragDx = 0;
      dragDy = 0;
    }
  });

  vStage.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pts.size === 2) {
      const [a, b] = Array.from(pts.values());
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      zoom.scale = clamp(pinchBase * (d / pinchStart), 1, 6);
      clampPan();
      setImgTransform();
      return;
    }

    if (pts.size === 1 && dragStart) {
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      if (Math.abs(dx) + Math.abs(dy) > 6) dragging = true;
      if (!dragging) return;

      if (zoom.scale > 1.05) {
        zoom.tx = dragStart.tx + dx;
        zoom.ty = dragStart.ty + dy;
        clampPan();
        setImgTransform();
      } else {
        // 原始比例：图片跟着手指走，松手够远就关掉
        dragDx = dx;
        dragDy = dy;
        const dist = Math.hypot(dx, dy);
        setImgTransform({ dx, dy, fade: Math.max(.35, 1 - dist / 520) });
      }
    }
  });

  const endPointer = e => {
    pts.delete(e.pointerId);
    if (pts.size < 2) pinchStart = 0;
    if (pts.size === 1) {
      const p = Array.from(pts.values())[0];
      dragStart = { x: p.x, y: p.y, tx: zoom.tx, ty: zoom.ty };
      return;
    }
    if (pts.size > 0) return;

    const moved = dragging;
    const dx = dragDx;
    const dy = dragDy;
    dragStart = null;
    dragging = false;

    if (!moved) {
      // 轻点：放大状态先还原，原始比例直接退出
      if (zoom.scale > 1.05) resetZoom();
      else closeViewer();
      return;
    }

    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 80);

    if (zoom.scale > 1.05) { springBack(); return; }

    const dist = Math.hypot(dx, dy);
    if (dist > 110) dismissBy(dx, dy);
    else springBack();
  };

  vStage.addEventListener('pointerup', endPointer);
  vStage.addEventListener('pointercancel', endPointer);

  vStage.addEventListener('click', e => {
    if (suppressClick) return;
    if (e.target === vStage) closeViewer();
  });

  vStage.addEventListener('wheel', e => {
    e.preventDefault();
    zoom.scale = clamp(zoom.scale * (e.deltaY < 0 ? 1.12 : 0.9), 1, 6);
    if (zoom.scale === 1) { zoom.tx = 0; zoom.ty = 0; }
    clampPan();
    applyZoom();
  }, { passive: false });

  /* ---- 裁剪手势 ---- */
  const cStage = $('#cropStage');

  const cropPoint = (cx, cy) => {
    const r = cStage.getBoundingClientRect();
    return {
      x: clamp(cx - r.left, 0, cropState.dispW),
      y: clamp(cy - r.top, 0, cropState.dispH)
    };
  };

  const cropStart = (cx, cy, target) => {
    if (!cropState.open) return;
    const p = cropPoint(cx, cy);
    const handle = target && target.closest ? target.closest('[data-handle]') : null;
    cropState.before = Object.assign({}, cropState.box);
    if (handle) {
      cropState.drag = { mode: 'resize', corner: handle.dataset.handle, box0: Object.assign({}, cropState.box) };
    } else {
      // 在图上任意位置按下都可以直接拖出一个新框（不用先找空白处）
      cropState.drag = { mode: 'new', sx: p.x, sy: p.y };
      cropState.box = { x: p.x, y: p.y, w: 0, h: 0 };
      paintCropBox();
    }
  };

  const cropMoveTo = (cx, cy) => {
    const d = cropState.drag;
    if (!d) return;
    const p = cropPoint(cx, cy);

    if (d.mode === 'new') {
      cropState.box = {
        x: Math.min(d.sx, p.x),
        y: Math.min(d.sy, p.y),
        w: Math.abs(p.x - d.sx),
        h: Math.abs(p.y - d.sy)
      };
    } else {
      const b0 = d.box0;
      let left = b0.x;
      let top = b0.y;
      let right = b0.x + b0.w;
      let bottom = b0.y + b0.h;
      if (d.corner.indexOf('l') >= 0) left = p.x;
      if (d.corner.indexOf('r') >= 0) right = p.x;
      if (d.corner.indexOf('t') >= 0) top = p.y;
      if (d.corner.indexOf('b') >= 0) bottom = p.y;
      const nx = Math.max(0, Math.min(left, right));
      const ny = Math.max(0, Math.min(top, bottom));
      cropState.box = {
        x: nx,
        y: ny,
        w: Math.min(cropState.dispW - nx, Math.abs(right - left)),
        h: Math.min(cropState.dispH - ny, Math.abs(bottom - top))
      };
    }
    paintCropBox();
  };

  const cropEnd = () => {
    if (!cropState.drag) return;
    cropState.drag = null;
    const b = cropState.box;
    if (b.w < 30 || b.h < 30) {
      const before = cropState.before;
      cropState.box = (before && before.w >= 30 && before.h >= 30)
        ? before
        : { x: 0, y: 0, w: cropState.dispW, h: cropState.dispH };
      paintCropBox();
    }
  };

  if ('PointerEvent' in window) {
    cStage.addEventListener('pointerdown', e => {
      try { cStage.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      cropStart(e.clientX, e.clientY, e.target);
    });
    cStage.addEventListener('pointermove', e => cropMoveTo(e.clientX, e.clientY));
    cStage.addEventListener('pointerup', cropEnd);
    cStage.addEventListener('pointercancel', cropEnd);
  } else {
    // 老版 iOS / 部分内嵌浏览器没有 Pointer Events，退回触摸事件
    cStage.addEventListener('touchstart', e => {
      const t = e.changedTouches[0];
      if (!t) return;
      cropStart(t.clientX, t.clientY, e.target);
      e.preventDefault();
    }, { passive: false });

    cStage.addEventListener('touchmove', e => {
      const t = e.changedTouches[0];
      if (!t) return;
      cropMoveTo(t.clientX, t.clientY);
      e.preventDefault();
    }, { passive: false });

    cStage.addEventListener('touchend', cropEnd);
    cStage.addEventListener('touchcancel', cropEnd);
  }

  cStage.addEventListener('pointerup', cropEnd);
  cStage.addEventListener('pointercancel', cropEnd);
  $('#cropCancel').addEventListener('click', closeCropper);
  $('#cropDone').addEventListener('click', applyCrop);

  // 买 / 卖 / 做 T
  $$('#sideSeg button').forEach(b => b.addEventListener('click', () => {
    ui.side = b.dataset.side;
    $$('#sideSeg button').forEach(x => x.classList.toggle('on', x === b));
    syncSideFields();
    updatePnlHint();
  }));

  ['#fCode', '#fName', '#fPrice', '#fQty', '#fFee', '#fBuyPrice', '#fBuyQty', '#fSellPrice', '#fSellQty'].forEach(sel => {
    const el = $(sel);
    if (el) el.addEventListener('input', updatePnlHintSoon);
  });

  $('#busyCancel').addEventListener('click', () => {
    busyCancelled = true;
    hideBusy();
    toast('已取消');
  });

  // 标签
  document.addEventListener('click', e => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const box = chip.parentElement;
    if (box.dataset.multi) {
      chip.classList.toggle('on');
    } else if (box.dataset.single) {
      $$('.chip', box).forEach(c => c.classList.toggle('on', c === chip && !c.classList.contains('on')));
    }
  });

  // 星级
  $$('#stars button').forEach(b => b.addEventListener('click', () => {
    ui.star = Number(b.dataset.star);
    paintStars();
  }));

  // 截图：添加
  document.addEventListener('click', e => {
    const add = e.target.closest('[data-add]');
    if (!add) return;
    (add.dataset.add === 'draft' ? $('#fShotInput') : $('#rShotInput')).click();
  });

  async function handleFiles(files, who) {
    const list = Array.from(files || []).filter(f => f.type && f.type.indexOf('image/') === 0);
    if (!list.length) return;

    const arr = [];
    const failed = [];
    showBusy(`处理图片 0/${list.length}`, true);
    let watchdog = null;
    try {
      // 总闸：万一某一步既没返回也没触发自己的超时，90 秒后强制收场
      watchdog = setTimeout(() => {
        busyCancelled = true;
        hideBusy();
        toast('处理超时，已中止；换张小一点的截图再试');
      }, 90000);

      for (let i = 0; i < list.length; i++) {
        if (busyCancelled) break;
        setBusyText(`处理图片 ${i + 1}/${list.length}`);
        // 让浏览器先把上面的文字画出来，再干重活，避免看起来像卡死
        await new Promise(r => setTimeout(r, 30));
        try {
          arr.push(await addImage(list[i]));
        } catch (err) {
          failed.push(err && err.message ? err.message : '处理失败');
        }
      }
    } finally {
      clearTimeout(watchdog);
      hideBusy();
    }

    if (arr.length) {
      if (who === 'draft') {
        ui.draftShots.push(...arr);
        renderShots('#fShots', ui.draftShots, 'draft');
      } else {
        ui.reviewShots.push(...arr);
        renderShots('#rShots', ui.reviewShots, 'review');
      }
    }

    if (failed.length) {
      toast(`成功 ${arr.length} 张，失败 ${failed.length} 张（${failed[0]}）`);
    } else if (arr.length) {
      toast(`已加 ${arr.length} 张图`);
    } else if (busyCancelled) {
      toast('已取消');
    }
  }

  $('#fShotInput').addEventListener('change', async e => {
    await handleFiles(e.target.files, 'draft');
    e.target.value = '';
  });
  $('#rShotInput').addEventListener('change', async e => {
    await handleFiles(e.target.files, 'review');
    e.target.value = '';
  });

  // 截图：裁剪
  document.addEventListener('click', e => {
    const c = e.target.closest('[data-crop]');
    if (!c) return;
    openCropper(Number(c.dataset.crop), c.dataset.who);
  });

  // 截图：删除
  document.addEventListener('click', e => {
    const rm = e.target.closest('[data-rm]');
    if (!rm) return;
    const i = Number(rm.dataset.rm);
    if (rm.dataset.who === 'draft') {
      ui.draftShots.splice(i, 1);
      renderShots('#fShots', ui.draftShots, 'draft');
    } else {
      ui.reviewShots.splice(i, 1);
      renderShots('#rShots', ui.reviewShots, 'review');
    }
  });

  // 保存
  $('#saveTrade').addEventListener('click', saveTrade);
  $('#fPnl').addEventListener('input', () => { ui.pnlManual = true; });
  $('#saveNote').addEventListener('click', saveNote);
  $('#saveQuote').addEventListener('click', saveQuote);
  $('#delQuote').addEventListener('click', deleteQuote);
  $('#qPin').addEventListener('click', () => pinQuoteBtn(!$('#qPin').classList.contains('on')));

  $('#editTrade').addEventListener('click', () => {
    const t = trades.find(x => x.id === ui.editingId);
    closeSheet();
    if (t) setTimeout(() => openTradeForm(t), 140);
  });

  // 心得 / 语录
  $$('#noteSeg button').forEach(b => b.addEventListener('click', () => setNoteTab(b.dataset.ntab)));
  $('#homeQuoteAll').addEventListener('click', () => {
    switchView('notes');
    setNoteTab('quotes');
  });

  // 列表 / 日历 / 图片 / 删除 / 提示
  document.addEventListener('click', e => {
    const img = e.target.closest('img[data-view]');
    if (img) { openViewer(img.dataset.view); return; }

    const sk = e.target.closest('[data-stock]');
    if (sk) {
      const key = sk.dataset.stock;
      if (ui.sheet) { closeSheet(); setTimeout(() => openStock(key), 140); }
      else openStock(key);
      return;
    }

    const pin = e.target.closest('[data-pin]');
    if (pin) { togglePin(pin.dataset.pin); return; }

    const quote = e.target.closest('[data-quote]');
    if (quote) {
      const r = quotes.find(x => x.id === quote.dataset.quote);
      if (r) openQuoteForm(r);
      return;
    }

    const qtag = e.target.closest('[data-qtag]');
    if (qtag) { ui.qtag = qtag.dataset.qtag; renderQuotes(); return; }

    const ti = e.target.closest('[data-trade]');
    if (ti) { openDetail(ti.dataset.trade); return; }

    const del = e.target.closest('[data-del]');
    if (del) { deleteTrade(del.dataset.del); return; }

    const note = e.target.closest('[data-note]');
    if (note) { openNoteFor(note.dataset.note); return; }

    const day = e.target.closest('[data-day]');
    if (day) { openNoteFor(day.dataset.day); return; }
  });

  // 流水 / 持仓 / 个股
  $$('#tradeSeg button').forEach(b => b.addEventListener('click', () => {
    ui.sub = b.dataset.sub;
    $$('#tradeSeg button').forEach(x => x.classList.toggle('on', x === b));
    $('#flowPane').hidden = ui.sub !== 'flow';
    $('#posPane').hidden = ui.sub !== 'pos';
    $('#stockPane').hidden = ui.sub !== 'stock';
  }));

  // 日历翻月
  $('#calPrev').addEventListener('click', () => {
    ui.calMonth = new Date(ui.calMonth.getFullYear(), ui.calMonth.getMonth() - 1, 1);
    renderCalendar();
  });
  $('#calNext').addEventListener('click', () => {
    ui.calMonth = new Date(ui.calMonth.getFullYear(), ui.calMonth.getMonth() + 1, 1);
    renderCalendar();
  });

  // 搜索
  $('#searchInput').addEventListener('input', e => {
    ui.query = e.target.value;
    renderSearchRaf();
  });

  // 设置
  $('#swTheme').addEventListener('click', () => {
    settings.theme = settings.theme === 'light' ? 'dark' : 'light';
    applySettings();
    scheduleSave();
  });

  $('#swUpdown').addEventListener('click', () => {
    settings.updown = settings.updown === 'intl' ? 'cn' : 'intl';
    applySettings();
    renderAll();
    scheduleSave();
  });

  $('#fsRange').addEventListener('input', e => {
    const zi = Number(e.target.value);
    settings.zoom = [0.94, 1, 1.1][zi];
    applySettingsRaf();
    scheduleSave();
  });

  $('#noteRange').addEventListener('input', e => {
    settings.noteZoom = Number(e.target.value);
    applySettingsRaf();
    scheduleSave();
  });

  $$('#fitSeg button').forEach(b => b.addEventListener('click', () => {
    settings.fit = b.dataset.fit === 'contain' ? 'contain' : 'cover';
    applySettings();
    scheduleSave();
  }));

  $('#wRange').addEventListener('input', e => {
    settings.boxW = Number(e.target.value) || 100;
    applySettingsRaf();
    scheduleSave();
  });

  $('#hRange').addEventListener('input', e => {
    settings.boxH = Number(e.target.value) || 150;
    applySettingsRaf();
    scheduleSave();
  });

  // 备份
  $('#exportBtn').addEventListener('click', exportBackup);
  $('#importBtn').addEventListener('click', () => $('#importFile').click());
  $('#importFile').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) await importBackup(f);
  });
  $('#clearBtn').addEventListener('click', clearAll);
  $('#aboutBtn').addEventListener('click', () => {
    toast(`交易手记 v1.0 · build ${BUILD} · 纯本地`);
  });

  // 离开页面时尽量落盘
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveNow();
  });
  window.addEventListener('pagehide', () => { saveNow(); });
}

/* ==========================================================
   Service Worker
   ========================================================== */
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol === 'file:') return;
  navigator.serviceWorker.register('sw.js').catch(() => { /* 离线能力不可用不影响使用 */ });
}

/* ==========================================================
   启动
   ========================================================== */
async function boot() {
  bindEvents();
  applySettings();

  const buildEl = $('#buildText');
  if (buildEl) buildEl.textContent = `v1.0 · build ${BUILD} · 可加到主屏幕`;

  try {
    await Store.open();
    await loadAll();
    renderAll();
    applySettings();
  } catch (e) {
    showFatal('本地存储打不开：' + (e.message || e) + '（无痕模式 / 隐私模式可能禁用 IndexedDB）');
    renderAll();
  }

  registerSW();
}

window.addEventListener('error', e => {
  if (e && e.message) showFatal('出错了：' + e.message + '（数据仍在本地，刷新试试）');
});
window.addEventListener('unhandledrejection', e => {
  const r = e && e.reason;
  showFatal('操作失败：' + (r && r.message ? r.message : r));
});

document.addEventListener('DOMContentLoaded', boot);





