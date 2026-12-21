/* Fuel Log: a standalone fuel and charging tracker for a plug-in hybrid.
   Data lives in this browser's localStorage. Receipt photos are sent to the
   Claude API with the user's own key, only when they scan. */
(() => {
'use strict';

const LS = 'fuellog.v1', KEY = 'fuellog.apikey';
const API = 'https://api.anthropic.com/v1/messages';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const fmt = (n, d = 1) => n == null || !isFinite(n) ? '–' : n.toLocaleString('en-GB', {minimumFractionDigits: d, maximumFractionDigits: d});
const eur = (n, d = 2) => n == null ? '–' : '€' + fmt(n, d);
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const dShort = s => { if (!s) return ''; const [, m, d] = s.split('-'); return +d + ' ' + MONTHS[+m - 1]; };
const num = v => {
  if (v == null) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  let s = String(v).trim().replace(/\s|€/g, '');
  if (!s) return null;
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else s = s.replace(',', '.');
  const n = parseFloat(s); return isFinite(n) ? n : null;
};
const km = v => { if (v == null || v === '') return null; const n = parseInt(String(v).replace(/\D/g, ''), 10); return n > 0 ? n : null; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

/* ---------------- storage ---------------- */
let S = {entries: [], trips: [], tariffs: [], dismissed: {}, tripImport: null, car: '', carType: null, model: 'claude-sonnet-5-5', lastBackup: null};
function load() {
  try { const j = JSON.parse(localStorage.getItem(LS) || 'null'); if (j && typeof j === 'object') S = {...S, ...j, entries: Array.isArray(j.entries) ? j.entries : [], trips: Array.isArray(j.trips) ? j.trips : [], tariffs: Array.isArray(j.tariffs) ? j.tariffs : []}; } catch {}
  // Logs from before car types existed were all plug-in hybrid logs.
  if (!S.carType && (S.entries.length || S.trips.length)) S.carType = 'phev';
}
/* ---------------- car type ----------------
   petrol, diesel, phev (petrol plug-in hybrid), phev-diesel, ev. Decides which gauges,
   costs and form options show, so a petrol car never sees empty charging boxes. */
const CT = () => S.carType || 'phev';
const hasFuel = () => CT() !== 'ev';
const hasElec = () => /^phev|^ev$/.test(CT());
const mixed = () => hasFuel() && hasElec();
const fuelName = () => /diesel/.test(CT()) ? 'Diesel' : 'Petrol';
const TYPES = [['petrol', 'Petrol'], ['diesel', 'Diesel'], ['phev', 'Plug-in hybrid'], ['ev', 'Electric']];
// Two rows of chips: what the car runs on, and for a plug-in hybrid what its engine burns.
function typePicker(boxType, engRow, boxEng, current, onChange) {
  let v = current;
  const draw = () => {
    const base = /^phev/.test(v || '') ? 'phev' : v;
    boxType.innerHTML = TYPES.map(([k, l]) => `<button type="button" class="chip${base === k ? ' on' : ''}" data-v="${k}">${l}</button>`).join('');
    engRow.hidden = base !== 'phev';
    boxEng.innerHTML = [['phev', 'Petrol'], ['phev-diesel', 'Diesel']].map(([k, l]) => `<button type="button" class="chip${v === k ? ' on' : ''}" data-v="${k}">${l}</button>`).join('');
  };
  boxType.onclick = e => { const b = e.target.closest('[data-v]'); if (!b) return; v = b.dataset.v !== 'phev' ? b.dataset.v : /^phev/.test(v || '') ? v : v === 'diesel' ? 'phev-diesel' : 'phev'; draw(); onChange(v); };
  boxEng.onclick = e => { const b = e.target.closest('[data-v]'); if (!b) return; v = b.dataset.v; draw(); onChange(v); };
  draw();
  return () => v;
}

function persist() {
  try { localStorage.setItem(LS, JSON.stringify(S)); return true; }
  catch (e) { toast('Could not save on this phone: ' + (e.message || e)); return false; }
}
const getKey = () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } };
const setKey = k => { try { k ? localStorage.setItem(KEY, k) : localStorage.removeItem(KEY); } catch {} };
try { navigator.storage?.persist?.(); } catch {}

/* ---------------- toast ---------------- */
let toastT;
function toast(t) { const el = $('toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), 3200); }

/* ---------------- trip log (myAudi) ----------------
   A trip is [end "YYYY-MM-DDTHH:MM", km, minutes, litres, kWh]. Its end time + km identify it,
   so importing overlapping exports never counts a journey twice. */
const T_END = 0, T_KM = 1, T_MIN = 2, T_L = 3, T_KWH = 4;
const tms = iso => Date.parse(iso + ':00');               // local time
const entryTs = e => Date.parse(e.date + 'T' + (/^\d\d:\d\d$/.test(e.time || '') ? e.time : '12:00') + ':00');
const DAY = 864e5;
function tripSpan() { const t = S.trips; return t.length ? {first: tms(t[0][T_END]), last: tms(t[t.length - 1][T_END])} : null; }
function tripSum(a, b, k = T_KM) { let s = 0; for (const t of S.trips) { const x = tms(t[T_END]); if (x > a && x <= b) s += t[k]; } return s; }
const covered = (span, t) => span && t >= span.first - 3 * DAY && t <= span.last + DAY / 2;

/* Fill in or refresh estimated odometer readings from the trip log.
   Real readings (typed, scanned or read from the dash) are fixed points and are never changed. */
function estimateOdos() {
  const span = tripSpan(); if (!span) return 0;
  const anchors = S.entries.filter(e => e.odo > 0 && e.odoSrc !== 'trip').map(e => ({e, t: entryTs(e)})).sort((a, b) => a.t - b.t);
  let n = 0;
  for (const e of S.entries) {
    if (e.type !== 'petrol' || (e.odo > 0 && e.odoSrc !== 'trip')) continue;
    const t = entryTs(e);
    if (!covered(span, t)) continue;
    let A = null, B = null;
    for (const a of anchors) { if (a.t <= t) A = a; else if (!B) B = a; }
    if (A && A.t < span.first - 12 * 36e5) A = null;        // fixed point from before the trip log began
    if (B && B.t > span.last + 12 * 36e5) B = null;          // fixed point after the trip log ends
    let est = null;
    if (A && B) {
      const logged = tripSum(A.t, B.t), real = B.e.odo - A.e.odo;
      const f = logged > 0 && real > 0 ? real / logged : 1;
      est = A.e.odo + tripSum(A.t, t) * (f > .7 && f < 1.6 ? f : 1);
    } else if (A && t <= span.last + DAY / 2) est = A.e.odo + tripSum(A.t, t);
    else if (B) est = B.e.odo - tripSum(t, B.t);
    if (est != null && est > 0) { const r = Math.round(est); if (e.odo !== r || e.odoSrc !== 'trip') { e.odo = r; e.odoSrc = 'trip'; n++; } }
  }
  return n;
}

/* What the trip log says, plus checks against the receipts. */
function tripStats() {
  const span = tripSpan(); if (!span) return null;
  let km = 0, l = 0, kwh = 0, evKm = 0;
  for (const t of S.trips) { km += t[T_KM]; l += t[T_L]; kwh += t[T_KWH]; if (t[T_L] < .05) evKm += t[T_KM]; }
  const alerts = [];
  const petrol = S.entries.filter(e => e.type === 'petrol').map(e => ({e, t: entryTs(e)})).sort((a, b) => a.t - b.t);
  const inLog = t => t >= span.first - 12 * 36e5 && t <= span.last + 12 * 36e5;
  // Missing fill-ups: between two full tanks the car burned clearly more than was refilled.
  let calR = 0, calC = 0, A = null;
  for (const p of petrol) {
    if (!p.e.full) continue;
    if (A && !p.e.missed && inLog(A.t) && inLog(p.t)) {
      const refilled = petrol.filter(x => x.t > A.t && x.t <= p.t).reduce((s, x) => s + (x.e.qty || 0), 0);
      const car = tripSum(A.t, p.t, T_L);
      if (car - refilled > Math.max(8, refilled * .25))
        alerts.push({lvl: 'warn', key: `fill:${A.e.date}>${p.e.date}:${Math.round(car)}:${Math.round(refilled)}`, text: `Probably a missing fill-up between ${dShort(A.e.date)} and ${dShort(p.e.date)}: the car burned about ${fmt(car, 0)} l, you logged ${fmt(refilled, 0)} l.`});
      else if (car > 2) { calR += refilled; calC += car; }
    }
    A = p;
  }
  // Gaps in the trip log: km between two real readings that no logged journey accounts for.
  const real = S.entries.filter(e => e.odo > 0 && e.odoSrc !== 'trip').map(e => ({e, t: entryTs(e)})).filter(x => inLog(x.t)).sort((a, b) => a.t - b.t);
  for (let i = 1; i < real.length; i++) {
    const a = real[i - 1], b = real[i], diff = (b.e.odo - a.e.odo) - tripSum(a.t, b.t);
    if (diff > Math.max(25, (b.e.odo - a.e.odo) * .05))
      alerts.push({lvl: 'info', key: `gap:${a.e.date}>${b.e.date}:${Math.round(diff / 10)}`, text: `The trip log is missing about ${fmt(diff, 0)} km between ${dShort(a.e.date)} and ${dShort(b.e.date)}. Estimated km in that stretch are scaled to fit your readings.`});
  }
  // Charging: per fully covered month, battery energy used vs energy charged.
  const months = [];
  const d0 = new Date(span.first), d1 = new Date(span.last);
  for (let y = d0.getFullYear(), m = d0.getMonth(); y < d1.getFullYear() || (y === d1.getFullYear() && m <= d1.getMonth()); m === 11 ? (y++, m = 0) : m++) {
    const from = new Date(y, m, 1).getTime(), to = new Date(y, m + 1, 1).getTime();
    if (from < span.first - DAY || to > span.last + DAY) continue;
    const used = tripSum(from, to, T_KWH);
    const key = y + '-' + pad(m + 1);
    const charged = S.entries.filter(e => e.type === 'charge' && String(e.date).startsWith(key)).reduce((s, e) => s + (e.qty || 0), 0);
    months.push({key, used, charged});
    if (used - charged > 20)
      alerts.push({lvl: 'info', key: `bat:${key}:${Math.round(used)}:${Math.round(charged)}`, text: `${MONTHS[m]} ${y}: the battery supplied about ${fmt(used, 0)} kWh but you logged ${fmt(charged, 0)} kWh of charging. A charge may be missing, or the engine charged the battery.`});
  }
  return {span, n: S.trips.length, km, l, kwh, evShare: km ? evKm / km : 0, evKm,
    carL: km ? l / km * 100 : null, carK: km ? kwh / km * 100 : null,
    calib: calC > 5 ? calR / calC : null, alerts, months};
}

/* ---- reading the myAudi export (zip or csv) ---- */
async function unzipCsvs(buf) {
  const v = new DataView(buf), u8 = new Uint8Array(buf), out = [];
  let eo = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) if (v.getUint32(i, true) === 0x06054b50) { eo = i; break; }
  if (eo < 0) throw new Error('not a zip file');
  let p = v.getUint32(eo + 16, true); const count = v.getUint16(eo + 10, true);
  for (let k = 0; k < count; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), lo = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + xl + cl;
    if (!/\.csv$/i.test(name)) continue;
    const ds = lo + 30 + v.getUint16(lo + 26, true) + v.getUint16(lo + 28, true);
    const raw = u8.slice(ds, ds + csize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) {
      if (typeof DecompressionStream === 'undefined') throw new Error('this browser cannot open zip files, unzip it and pick the CSV');
      data = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    } else continue;
    out.push({name, text: new TextDecoder().decode(data)});
  }
  return out;
}
function splitCsvLine(line) {
  const cells = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ';') { cells.push(cur); cur = ''; }
    else cur += c;
  }
  cells.push(cur); return cells.map(x => x.trim());
}
const DT_RE = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4}),?\s+(\d{1,2}):(\d{2})/;
function parseTripCsv(text) {
  const rows = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(splitCsvLine).filter(r => DT_RE.test(r[0] || '') && r.length >= 8);
  if (!rows.length) return [];
  // Number format: English (1,234.56) or German (1.234,56)? Decide from the litre and kWh totals.
  let en = 0, de = 0;
  for (const r of rows) for (const c of [r[6], r[7], r[4], r[5]]) { if (/^\d[\d,]*\.\d+$/.test(c)) en++; else if (/^\d[\d.]*,\d+$/.test(c)) de++; }
  const n = c => { c = String(c || '').replace(/\s/g, ''); if (!c) return 0; c = de > en ? c.replace(/\./g, '').replace(',', '.') : c.replace(/,/g, ''); const x = parseFloat(c); return isFinite(x) ? x : 0; };
  // Date order: day first unless a second part above 12 proves otherwise.
  let monthFirst = false;
  for (const r of rows) { const m = r[0].match(DT_RE); if (+m[2] > 12) monthFirst = true; if (+m[1] > 12) { monthFirst = false; break; } }
  const out = [];
  for (const r of rows) {
    const m = r[0].match(DT_RE);
    const d = monthFirst ? m[2] : m[1], mo = monthFirst ? m[1] : m[2];
    const end = `${m[3]}-${pad(mo)}-${pad(d)}T${pad(m[4])}:${m[5]}`;
    const dur = (r[2].match(/^(\d+):(\d{2})/) || []);
    const t = [end, n(r[1]), dur.length ? +dur[1] * 60 + +dur[2] : 0, n(r[6]), n(r[7])];
    if (t[T_KM] > 0 && t[T_KM] < 2000) out.push(t);       // skips the cumulative long-term line
  }
  return out;
}
function mergeTrips(list) {
  const key = t => t[T_END] + '|' + Math.round(t[T_KM]);
  const byEnd = new Map(S.trips.map(t => [t[T_END], t]));
  let added = 0, replaced = 0;
  for (const t of list) {
    const old = byEnd.get(t[T_END]);
    if (!old) added++; else if (key(old) !== key(t) || old[T_L] !== t[T_L]) replaced++;
    byEnd.set(t[T_END], t);
  }
  S.trips = [...byEnd.values()].sort((a, b) => a[T_END].localeCompare(b[T_END]));
  return {added, replaced};
}

/* ---------------- maths ---------------- */
function calc(list) {
  const byOdo = (a, b) => a.odo - b.odo || String(a.date).localeCompare(b.date);
  const withOdo = list.filter(e => e.odo > 0).sort(byOdo);
  const p = list.filter(e => e.type === 'petrol' && e.odo > 0).sort(byOdo);
  const tanks = []; let last = null, acc = 0;
  for (const e of p) {
    // A missed entry before this one breaks the chain: start counting again from here.
    if (e.missed) { last = e.full ? e : null; acc = 0; continue; }
    if (!last) { if (e.full) last = e; continue; }
    acc += e.qty || 0;
    if (e.full) { const d = e.odo - last.odo; if (d > 0) tanks.push({to: e, km: d, l: acc, per: acc / d * 100}); last = e; acc = 0; }
  }
  const tl = tanks.reduce((s, t) => s + t.l, 0), tk = tanks.reduce((s, t) => s + t.km, 0);
  // Split the history into stretches with no missed entries. Each stretch counts the km between
  // its first and last odometer reading, and everything paid after its first entry.
  const segs = []; let cur = [];
  for (const e of withOdo) { if (e.missed && cur.length) { segs.push(cur); cur = []; } cur.push(e); }
  if (cur.length) segs.push(cur);
  let dist = 0, kwh = 0, cost = 0, costP = 0, costE = 0;
  for (const sg of segs) {
    if (sg.length < 2) continue;
    const a = sg[0], z = sg[sg.length - 1];
    dist += z.odo - a.odo;
    const inSeg = list.filter(e => e !== a && (e.odo > 0 ? sg.includes(e) : String(e.date) > String(a.date) && String(e.date) <= String(z.date)));
    for (const e of inSeg) {
      cost += e.total || 0;
      if (e.type === 'charge') { kwh += e.qty || 0; costE += e.total || 0; } else costP += e.total || 0;
    }
  }
  const sum = (arr, k) => arr.reduce((s, e) => s + (e[k] || 0), 0);
  const y = String(new Date().getFullYear()), m = today().slice(0, 7);
  const yr = list.filter(e => String(e.date).startsWith(y)), mo = list.filter(e => String(e.date).startsWith(m));
  return {
    tanks, dist,
    petrol: tk > 0 ? tl / tk * 100 : null,
    elec: dist > 0 ? kwh / dist * 100 : null,
    cost: dist > 0 ? cost / dist * 100 : null,
    // Cost per km split by what was paid for, over the same km, so petrol + electric = overall.
    perKmP: dist > 0 ? costP / dist : null, perKmE: dist > 0 ? costE / dist : null, perKm: dist > 0 ? cost / dist : null,
    spP: sum(list.filter(e => e.type === 'petrol'), 'total'),
    spE: sum(list.filter(e => e.type === 'charge'), 'total'),
    year: sum(yr, 'total'), yearN: yr.length,
    month: sum(mo, 'total'), monthL: sum(mo.filter(e => e.type === 'petrol'), 'qty'), monthK: sum(mo.filter(e => e.type === 'charge'), 'qty'), monthN: mo.length,
    maxOdo: withOdo.length ? withOdo[withOdo.length - 1].odo : null
  };
}

/* ---------------- periods ----------------
   Averages for a stretch of time: the last tank, a calendar month, or everything.
   Petrol is only known per full tank, so each tank's litres and cost are spread over the km
   driven on it: by the car's own litres where the trip log covers the tank, otherwise by km. */
const PKEY = 'fuellog.period';
let P = {kind: 'tank', off: 0};
try { const j = JSON.parse(localStorage.getItem(PKEY) || 'null'); if (j && ['tank', 'month', 'all'].includes(j.kind)) P = {kind: j.kind, off: 0}; } catch {}
const savePeriod = () => { try { localStorage.setItem(PKEY, JSON.stringify({kind: P.kind})); } catch {} };

function tankIntervals() {
  const p = S.entries.filter(e => e.type === 'petrol' && e.odo > 0).map(e => ({e, t: entryTs(e)}))
    .sort((a, b) => a.e.odo - b.e.odo || a.t - b.t);
  const out = []; let A = null, l = 0, cost = 0;
  for (const x of p) {
    if (x.e.missed) { A = x.e.full ? x : null; l = 0; cost = 0; continue; }   // a forgotten fill-up breaks the chain
    if (!A) { if (x.e.full) A = x; continue; }
    l += x.e.qty || 0; cost += x.e.total || 0;
    if (x.e.full) { if (x.e.odo > A.e.odo && x.t > A.t) out.push({A, B: x, km: x.e.odo - A.e.odo, l, cost}); A = x; l = 0; cost = 0; }
  }
  return out;
}
function readings() {
  return S.entries.filter(e => e.odo > 0).map(e => ({odo: e.odo, t: entryTs(e)})).sort((a, b) => a.t - b.t || a.odo - b.odo);
}
// Odometer at any moment between two readings: follows the trip log where it has journeys, else straight-line in time.
function odoAt(R, t) {
  let a = null, b = null;
  for (const r of R) { if (r.t <= t) a = r; else { b = r; break; } }
  if (!a) return R.length ? R[0].odo : 0;
  if (!b || a.t === t) return a.odo;
  const logged = tripSum(a.t, b.t);
  const f = logged > 0 ? tripSum(a.t, t) / logged : (t - a.t) / (b.t - a.t);
  return a.odo + (b.odo - a.odo) * f;
}
function periodRange() {
  if (P.kind === 'tank' && !hasFuel()) P.kind = 'month';
  if (P.kind === 'tank') {
    const I = tankIntervals(); if (!I.length) return null;
    P.off = Math.max(-(I.length - 1), Math.min(0, P.off));
    const t = I[I.length - 1 + P.off];
    return {from: t.A.t, to: t.B.t, label: dShort(t.A.e.date) + ' – ' + dShort(t.B.e.date),
      canPrev: P.off > -(I.length - 1), canNext: P.off < 0};
  }
  if (P.kind === 'month') {
    const n = new Date(); const d = new Date(n.getFullYear(), n.getMonth() + P.off, 1);
    const R = readings(); const first = R.length ? R[0].t : Date.now();
    const earliest = new Date(new Date(first).getFullYear(), new Date(first).getMonth(), 1).getTime();
    return {from: d.getTime(), to: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime(),
      label: MONTHS[d.getMonth()] + ' ' + d.getFullYear(), canPrev: d.getTime() > earliest, canNext: P.off < 0};
  }
  const R = readings(); if (R.length < 2) return null;
  const f = new Date(R[0].t), l = new Date(R[R.length - 1].t);
  const ds = d => d.getDate() + ' ' + MONTHS[d.getMonth()] + (f.getFullYear() !== l.getFullYear() ? ' ' + d.getFullYear() : '');
  return {from: -Infinity, to: Infinity, label: ds(f) + ' – ' + ds(l), canPrev: false, canNext: false};
}
function periodStats(rg) {
  const R = readings();
  const z = {km: 0, l: 0, pKm: 0, costP: 0, kwh: 0, costE: 0};
  if (!rg || R.length < 2) return z;
  const a = Math.max(rg.from, R[0].t), b = Math.min(rg.to, R[R.length - 1].t);
  if (b > a) z.km = odoAt(R, b) - odoAt(R, a);
  for (const I of tankIntervals()) {
    const o0 = Math.max(a, I.A.t), o1 = Math.min(b, I.B.t); if (o1 <= o0) continue;
    const dk = odoAt(R, o1) - odoAt(R, o0);
    const carL = tripSum(I.A.t, I.B.t, T_L);
    const share = carL > 1 ? tripSum(o0, o1, T_L) / carL : dk / I.km;
    z.l += I.l * share; z.costP += I.cost * share; z.pKm += dk;
  }
  for (const e of S.entries) {
    if (e.type !== 'charge') continue;
    const t = entryTs(e);
    if (t > a && t <= b) { z.kwh += e.qty || 0; z.costE += e.total || 0; }
  }
  const per = (v, k) => k > 1 ? v / k : null;
  z.petrol = z.pKm > 1 ? z.l / z.pKm * 100 : null;
  z.elec = per(z.kwh, z.km) != null ? z.kwh / z.km * 100 : null;
  z.perKmP = per(z.costP, z.pKm);
  z.perKmE = per(z.costE, z.km);
  z.perKm = z.perKmP != null || z.perKmE != null ? (z.perKmP || 0) + (z.perKmE || 0) : null;
  z.cost = z.perKm != null ? z.perKm * 100 : null;
  return z;
}

function applyCarType() {
  const f = hasFuel(), e = hasElec(), m = f && e, fn = fuelName();
  $('gP').hidden = !f; $('gE').hidden = !e; $('cluster').classList.toggle('single', !m);
  $('lblKmP').textContent = fn.toLowerCase() + ' / km'; $('lblSpP').textContent = fn;
  $('cellKmP').hidden = $('cellKmE').hidden = !m; $('costStats').classList.toggle('one', !m);
  $('lblKm').textContent = m ? 'overall / km' : 'per km';
  $('split').hidden = $('legend').hidden = !m;
  $('tankCard').classList.toggle('gone', !f); $('tankTitle').textContent = fn + ' per tank';
  $('tankHint').textContent = e ? 'Each bar runs from one full tank to the next and includes km driven on electricity.' : 'Each bar runs from one full tank to the next.';
  document.querySelector('#pSeg [data-p=tank]').hidden = !f;
  $('pSeg').classList.toggle('two', !f);
  $('segP').textContent = fn; $('seg').hidden = !m;
  $('fGrade').placeholder = /diesel/.test(CT()) ? 'Diesel' : 'Super E10';
  $('tariffCard').hidden = !e;
  $('fab').setAttribute('aria-label', m ? 'Add fill-up or charge' : f ? 'Add fill-up' : 'Add charge');
}

/* ---------------- gauge ---------------- */
function gauge(el, {value, max, cls, label, unit, dec}) {
  const cx = 100, cy = 96, r = 72, a0 = 135, sweep = 270;
  const pt = (ang, rad) => { const a = ang * Math.PI / 180; return [cx + rad * Math.cos(a), cy + rad * Math.sin(a)]; };
  const arc = (from, to, rad) => {
    const [x1, y1] = pt(from, rad), [x2, y2] = pt(to, rad);
    return `M${x1.toFixed(2)} ${y1.toFixed(2)} A${rad} ${rad} 0 ${to - from > 180 ? 1 : 0} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  };
  const frac = value == null ? 0 : Math.max(0, Math.min(1, value / max));
  let ticks = '';
  for (let i = 0; i <= 30; i++) {
    const a = a0 + sweep * i / 30, big = i % 6 === 0;
    const [x1, y1] = pt(a, r + 9), [x2, y2] = pt(a, r + (big ? 17 : 13));
    const lit = value != null && i / 30 <= frac + 1e-9;
    ticks += `<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" class="tk${big ? ' big' : ''}"${lit ? ` style="stroke:var(${cls === 'p' ? '--red' : '--blue'})"` : ''}/>`;
  }
  el.className = 'gauge ' + cls;
  el.innerHTML = `<svg viewBox="0 6 200 174" aria-label="${label}: ${value == null ? 'no data yet' : fmt(value, dec) + ' ' + unit}">
    ${ticks}
    <path d="${arc(a0, a0 + sweep, r)}" class="track"/>
    ${frac > 0.002 ? `<path d="${arc(a0, a0 + sweep * frac, r)}" class="val"/>` : ''}
    <text x="100" y="${value == null ? 100 : 104}" class="gv${value == null ? ' nil' : ''}">${value == null ? '–' : fmt(value, dec)}</text>
    <text x="100" y="126" class="gu">${unit}</text>
    <text x="100" y="172" class="gl">${label}</text>
  </svg>`;
}

/* ---------------- tank chart ---------------- */
let lastCalc = null;
function drawTanks() {
  const svg = $('tankChart'); if (!lastCalc) return;
  const w = Math.max(240, svg.clientWidth || 320), h = 160;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const t = lastCalc.tanks.slice(-12);
  if (!t.length) {
    svg.innerHTML = `<text x="${w / 2}" y="${h / 2}" text-anchor="middle" class="none">Needs two full tanks with the odometer</text>`;
    $('tankAvg').textContent = ''; return;
  }
  const top = 22, bottom = 22, ch = h - top - bottom;
  const max = Math.max(...t.map(x => x.per), lastCalc.petrol || 0) * 1.12;
  const n = t.length, gap = Math.min(10, w / n * .3), bw = Math.min(34, (w - gap * (n - 1)) / n);
  const total = n * bw + (n - 1) * gap, x0 = (w - total) / 2;
  let out = '';
  t.forEach((x, i) => {
    const bh = Math.max(3, x.per / max * ch), bx = x0 + i * (bw + gap), by = top + ch - bh, isLast = i === n - 1;
    out += `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="${Math.min(6, bw / 3).toFixed(1)}" fill="var(--red)" opacity="${isLast ? 1 : .42}" stroke="none"><title>${esc(dShort(x.to.date))}: ${fmt(x.per, 1)} l/100 km over ${fmt(x.km, 0)} km</title></rect>`;
    if (isLast || n <= 6) out += `<text x="${(bx + bw / 2).toFixed(1)}" y="${(by - 6).toFixed(1)}" text-anchor="middle" class="vl">${fmt(x.per, 1)}</text>`;
    if (n <= 8 || i % 2 === (n - 1) % 2) out += `<text x="${(bx + bw / 2).toFixed(1)}" y="${h - 5}" text-anchor="middle">${esc(dShort(x.to.date))}</text>`;
  });
  if (lastCalc.petrol) {
    const ay = top + ch - lastCalc.petrol / max * ch;
    out = `<line x1="0" x2="${w}" y1="${ay.toFixed(1)}" y2="${ay.toFixed(1)}" class="avg"/>` + out;
  }
  svg.innerHTML = out;
  $('tankAvg').textContent = 'avg ' + fmt(lastCalc.petrol, 1) + ' l/100 km';
}
new ResizeObserver(() => drawTanks()).observe($('tankChart'));

/* ---------------- render ---------------- */
const ICON = {
  petrol: '<svg viewBox="0 0 24 24"><path d="M4 21V5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v16M3 21h13M4 10h11"/><path d="M15 8h2a2 2 0 0 1 2 2v6.5a1.5 1.5 0 0 0 3 0V8l-3-3"/></svg>',
  charge: '<svg viewBox="0 0 24 24"><path d="M13 2 5 13h6l-1 9 8-11h-6l1-9Z"/></svg>'
};
function render() {
  const c = lastCalc = calc(S.entries);
  $('carName').textContent = S.car || 'My car';
  $('carSub').textContent = c.maxOdo ? fmt(c.maxOdo, 0) + ' km · ' + S.entries.length + ' entries' : (mixed() ? 'Fuel and charging log' : hasFuel() ? 'Fuel log' : 'Charging log');
  applyCarType();

  const rg = periodRange(), ps = periodStats(rg);
  document.querySelectorAll('#pSeg button').forEach(b => b.classList.toggle('on', b.dataset.p === P.kind));
  $('pLabel').textContent = rg ? rg.label : (P.kind === 'tank' ? 'Needs two full tanks with km' : 'Needs two km readings');
  $('pPrev').disabled = !rg?.canPrev; $('pNext').disabled = !rg?.canNext;
  $('pNav').classList.toggle('static', P.kind === 'all');

  const scale = (v, steps) => steps.find(x => v == null || v * 1.25 <= x) ?? steps[steps.length - 1];
  gauge($('gP'), {value: ps.petrol, max: scale(ps.petrol, [10, 15, 20, 30]), cls: 'p', label: fuelName(), unit: 'l / 100 km', dec: 1});
  gauge($('gE'), {value: ps.elec, max: scale(ps.elec, [5, 10, 20, 30, 40]), cls: 'e', label: 'Electric', unit: 'kWh / 100 km', dec: 1});

  $('costBig').textContent = fmt(ps.cost, 2); $('costBig').classList.toggle('nil', ps.cost == null);
  const has = S.entries.length > 0;
  $('emptyCard').hidden = has; $('tankCard').hidden = !has; $('pairCards').hidden = !has; $('periodBar').hidden = !has;
  const ready = hasFuel() ? c.petrol != null : c.elec != null;
  $('gaugeHint').hidden = ready && ps.km > 1;
  $('gaugeHint').textContent = !ready ? (hasFuel() ? 'Averages appear after two full tanks with the km logged.' : 'Averages appear once two charges have the km logged.') : 'No km logged in this period yet.';
  let hideKey = false; try { hideKey = !!localStorage.getItem('fuellog.hideKeyBanner'); } catch {}
  $('keyBanner').hidden = !!getKey() || hideKey;
  const perKm = v => v == null ? '–' : '€' + fmt(v, 3);
  $('costKmP').textContent = perKm(ps.perKmP); $('costKmE').textContent = perKm(ps.perKmE); $('costKm').textContent = perKm(ps.perKm);
  $('distKm').textContent = ps.km > 1 ? fmt(ps.km, 0) : '–';
  const sp = ps.costP + ps.costE;
  $('spTot').textContent = eur(sp, 0);
  const sEl = $('split');
  sEl.querySelector('.p').style.width = sp ? (ps.costP / sp * 100) + '%' : '0';
  sEl.querySelector('.e').style.width = sp ? (ps.costE / sp * 100) + '%' : '0';
  $('spP').textContent = eur(ps.costP, 0); $('spE').textContent = eur(ps.costE, 0);

  $('mMonth').textContent = eur(c.month, 0);
  $('mMonthSub').textContent = c.monthN ? [c.monthL ? fmt(c.monthL, 0) + ' l' : '', c.monthK ? fmt(c.monthK, 0) + ' kWh' : ''].filter(Boolean).join(' · ') : 'nothing yet';
  $('mYearLbl').textContent = 'In ' + new Date().getFullYear();
  $('mYear').textContent = eur(c.year, 0);
  $('mYearSub').textContent = c.yearN ? c.yearN + ' entr' + (c.yearN === 1 ? 'y' : 'ies') : 'nothing yet';

  drawTanks();

  // backup nag
  const days = S.lastBackup ? (Date.now() - Date.parse(S.lastBackup)) / 864e5 : Infinity;
  const nag = S.entries.length >= 4 && days > 45;
  $('backupNag').hidden = !nag;
  if (nag) $('nagText').textContent = S.lastBackup ? 'Last backup ' + Math.floor(days) + ' days ago. Your log only lives on this phone.' : 'Your log only lives on this phone. Save a backup to Drive.';

  // latest entry card
  const sorted = [...S.entries].sort((a, b) => String(b.date).localeCompare(a.date) || (b.odo || 0) - (a.odo || 0));
  const lc = $('lastCard');
  if (sorted[0]) { lc.hidden = false; lc.innerHTML = rowInner(sorted[0], true); lc.onclick = () => openForm(sorted[0]); }
  else lc.hidden = true;

  renderLog(sorted);
  renderTrips();
}
function renderTrips() {
  const st = tripStats(), card = $('tripCard');
  card.hidden = !st; if (!st) return;
  $('tripRange').textContent = new Date(st.span.first).toLocaleDateString('en-GB', {day: 'numeric', month: 'short'}) + ' – ' + new Date(st.span.last).toLocaleDateString('en-GB', {day: 'numeric', month: 'short'}) + ' · ' + st.n + ' trips';
  $('tEv').textContent = fmt(st.evShare * 100, 0) + '%';
  $('tCarL').textContent = fmt(st.carL, 1);
  $('tCarK').textContent = fmt(st.carK, 1);
  $('tKm').textContent = fmt(st.km, 0);
  $('evBar').style.width = (st.evShare * 100).toFixed(1) + '%';
  $('tripCalib').textContent = st.calib
    ? `Your receipts show ${fmt(Math.abs(st.calib - 1) * 100, 0)}% ${st.calib >= 1 ? 'more' : 'less'} petrol than the car's trip computer reports. That's normal; the receipts are the true figure.`
    : 'Electric-only share counts trips that used no petrol at all.';
  // Notes can be hidden with "Got it". A hidden note comes back by itself if its numbers change.
  const hidden = S.dismissed || {};
  const box = $('tripAlerts'); box.textContent = '';
  const shown = st.alerts.filter(a => !hidden[a.key]), nHidden = st.alerts.length - shown.length;
  for (const a of shown) {
    const d = document.createElement('div'); d.className = 'alert ' + a.lvl;
    const t = document.createElement('span'); t.textContent = a.text;
    const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Got it';
    b.addEventListener('click', () => { S.dismissed = {...(S.dismissed || {}), [a.key]: new Date().toISOString().slice(0, 10)}; persist(); renderTrips(); });
    d.append(t, b); box.append(d);
  }
  if (nHidden) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'linkbtn showhidden';
    b.textContent = `${nHidden} hidden note${nHidden === 1 ? '' : 's'} · Show`;
    b.addEventListener('click', () => { const h = {...(S.dismissed || {})}; for (const a of st.alerts) delete h[a.key]; S.dismissed = h; persist(); renderTrips(); });
    box.append(b);
  }
}
function rowInner(e, isLast) {
  const ch = e.type === 'charge', u = ch ? 'kWh' : 'l';
  const unit = e.unit ?? (e.qty ? e.total / e.qty : null);
  const title = ch ? fmt(e.qty, 1) + ' kWh' : fmt(e.qty, 2) + ' l' + (e.grade ? ' ' + e.grade : '');
  const sub = [isLast ? 'Latest · ' + dShort(e.date) : dShort(e.date), e.odo ? (e.odoSrc === 'trip' ? '≈' : '') + fmt(e.odo, 0) + ' km' : 'no km', e.station].filter(Boolean).join(' · ');
  return `<span class="ei ${ch ? 'charge' : 'petrol'}">${ICON[ch ? 'charge' : 'petrol']}</span>
    <span class="et"><b>${esc(title)}${!ch && e.full === false ? '<span class="part">part</span>' : ''}${e.missed ? '<span class="part gap">gap before</span>' : ''}</b><span>${esc(sub)}</span></span>
    <span class="ea"><b>${esc(eur(e.total))}</b><span>${unit != null ? esc('€' + fmt(unit, 3) + '/' + u) : ''}</span></span>`;
}
function renderLog(sorted) {
  const list = $('logList'); list.textContent = '';
  $('logEmpty').hidden = !!sorted.length;
  $('logCount').textContent = sorted.length ? sorted.length + ' entr' + (sorted.length === 1 ? 'y' : 'ies') : '';
  const groups = new Map();
  for (const e of sorted) { const k = String(e.date).slice(0, 7); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); }
  for (const [k, arr] of groups) {
    const [y, m] = k.split('-');
    const h = document.createElement('div'); h.className = 'mhead';
    h.innerHTML = `<b>${esc((MONTHS[+m - 1] || '?') + ' ' + y)}</b><span>${esc(eur(arr.reduce((s, e) => s + (e.total || 0), 0)))}</span>`;
    const box = document.createElement('div'); box.className = 'rows';
    for (const e of arr) { const b = document.createElement('button'); b.className = 'erow'; b.type = 'button'; b.innerHTML = rowInner(e); b.onclick = () => openForm(e); box.append(b); }
    list.append(h, box);
  }
}

/* ---------------- navigation ---------------- */
let view = 'cockpit';
function go(v) {
  view = v;
  document.querySelectorAll('.view').forEach(s => s.classList.toggle('active', s.id === 'view-' + v));
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === v));
  $('openSettings').classList.toggle('on', v === 'settings');
  if (v === 'settings') fillSettings();
  window.scrollTo({top: 0});
  if (v === 'cockpit') drawTanks();
}
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => go(t.dataset.view)));
$('openSettings').addEventListener('click', () => go(view === 'settings' ? 'cockpit' : 'settings'));
document.addEventListener('click', e => { const g = e.target.closest('[data-go]'); if (g) go(g.dataset.go); });

/* ---------------- sheets ---------------- */
let openSheet = null;
function showSheet(id) {
  if (openSheet) $(openSheet).hidden = true;
  openSheet = id; $('scrim').hidden = false; $(id).hidden = false; $(id).scrollTop = 0;
  document.body.style.overflow = 'hidden';
}
function closeSheet() {
  if (openSheet) $(openSheet).hidden = true;
  openSheet = null; $('scrim').hidden = true; document.body.style.overflow = '';
}
$('scrim').addEventListener('click', () => { if (openSheet !== 'setupSheet') closeSheet(); });
$('formClose').addEventListener('click', closeSheet);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && openSheet && openSheet !== 'setupSheet') closeSheet(); });
$('fab').addEventListener('click', () => showSheet('addSheet'));
$('chManual').addEventListener('click', () => openForm(null));
$('chScan').addEventListener('click', () => {
  if (!getKey()) { closeSheet(); go('settings'); toast('Add your Claude API key first. Or enter the fill-up by hand.'); $('apiKey').focus(); return; }
  if (!navigator.onLine) { toast('No signal. Enter it by hand for now.'); openForm(null); return; }
  $('pick').click();
});

/* ---------------- form ---------------- */
let editing = null, fType = 'petrol', odoWasTrip = null, autoPrice = false;
function setType(t) {
  fType = t === 'charge' ? 'charge' : 'petrol';
  document.querySelectorAll('#seg button').forEach(b => b.classList.toggle('on', b.dataset.type === fType));
  const ch = fType === 'charge';
  $('qtyLab').textContent = ch ? 'kWh charged' : 'Litres';
  $('unitLab').textContent = ch ? '€ per kWh' : '€ per litre';
  $('gradeF').hidden = ch; $('fullF').hidden = ch;
  $('stationF').classList.toggle('span2', ch);
  $('formTitle').textContent = (editing ? 'Edit ' : 'New ') + (ch ? 'charge' : 'fill-up');
  renderFormTariffs();
}
document.querySelectorAll('#seg button').forEach(b => b.addEventListener('click', () => setType(b.dataset.type)));
function openForm(e, note, lowConf, fromTariff) {
  editing = e && e.id && S.entries.some(x => x.id === e.id) ? e.id : null;
  $('fQty').value = e?.qty ?? ''; $('fTotal').value = e?.total ?? '';
  $('fOdo').value = e?.odo ?? ''; $('fDate').value = e?.date || today(); $('fTime').value = e?.time || '';
  odoWasTrip = e?.odoSrc === 'trip' ? e.odo : null;
  $('odoHint').hidden = odoWasTrip == null;
  $('fUnit').value = e?.unit ?? ''; $('fGrade').value = e?.grade || '';
  $('fStation').value = e?.station || ''; $('fFull').checked = e?.full !== false;
  $('fNote').value = e?.note || ''; $('fMissed').checked = !!e?.missed;
  $('formMsg').textContent = ''; $('formMsg').className = 'msg';
  resetAck();
  const n = $('aiNote'); n.hidden = !note; n.textContent = note || ''; n.classList.toggle('low', !!lowConf);
  $('delBtn').hidden = !editing; $('delBtn').textContent = 'Delete entry'; delete $('delBtn').dataset.sure;
  autoPrice = !!(fromTariff && e?.unit);
  setType(e?.type || (hasFuel() ? 'petrol' : 'charge'));
  showSheet('formSheet');
}
function formMsg(t, cls = 'err') { const m = $('formMsg'); m.textContent = t; m.className = 'msg ' + cls; }

// Saved charging prices in the form: tap one to fill in the charger, price and total.
function tariffChips(box, active, onPick) {
  box.innerHTML = S.tariffs.map(t => `<button type="button" class="chip${active && active.id === t.id ? ' on' : ''}" data-t="${esc(t.id)}">${esc(t.name)}<small>€${fmt(t.price, 3)}</small></button>`).join('');
  box.querySelectorAll('button').forEach(b => b.addEventListener('click', () => onPick(S.tariffs.find(t => t.id === b.dataset.t))));
}
function renderFormTariffs() {
  const ch = fType === 'charge';
  const st = $('fStation').value.trim(), unit = num($('fUnit').value);
  const active = S.tariffs.find(t => t.name === st && Math.abs(t.price - (unit ?? -1)) < 1e-6) || null;
  $('tariffF').hidden = !ch || !S.tariffs.length;
  if (ch && S.tariffs.length) tariffChips($('fTariffs'), active, t => {
    $('fStation').value = t.name; $('fUnit').value = t.price;
    const q = num($('fQty').value); if (q) $('fTotal').value = round2(q * t.price);
    autoPrice = true; resetAck(); $('formMsg').textContent = ''; renderFormTariffs();
  });
  // Offer to remember a price typed for a charger that has none saved yet.
  const q = num($('fQty').value), tot = num($('fTotal').value);
  const price = unit ?? (q && tot ? +(tot / q).toFixed(3) : null);
  const known = S.tariffs.find(t => t.name.toLowerCase() === st.toLowerCase());
  const offer = ch && st && price > 0 && (!known || Math.abs(known.price - price) > 1e-6);
  $('rememberPrice').hidden = !offer;
  if (offer) { $('rememberPrice').textContent = (known ? 'Update' : 'Remember') + ` €${fmt(price, 3)}/kWh for ${st}`; $('rememberPrice').dataset.price = price; }
}
$('rememberPrice').addEventListener('click', () => {
  const st = $('fStation').value.trim(), p = +$('rememberPrice').dataset.price;
  if (saveTariff(st, p)) { renderFormTariffs(); toast(`Saved: €${fmt(p, 3)}/kWh at ${st}`); }
});
['fStation', 'fUnit', 'fTotal'].forEach(id => $(id).addEventListener('input', () => { if (id === 'fTotal') autoPrice = false; renderFormTariffs(); }));
$('fQty').addEventListener('input', () => {
  const q = num($('fQty').value), u = num($('fUnit').value);
  if (autoPrice && fType === 'charge' && q && u) $('fTotal').value = round2(q * u);
  renderFormTariffs();
});

/* ---- data checks: odometer order, big jumps, duplicates ---- */
const JUMP_KM = 3000;
function checks(doc) {
  const out = [], others = S.entries.filter(x => x.id !== doc.id);
  if (doc.odo) {
    const withOdo = others.filter(x => x.odo > 0);
    const before = withOdo.filter(x => x.date < doc.date || (x.date === doc.date && x.created < (doc.created || '~')))
      .sort((a, b) => b.date.localeCompare(a.date) || b.odo - a.odo)[0];
    const after = withOdo.filter(x => x.date > doc.date).sort((a, b) => a.date.localeCompare(b.date) || a.odo - b.odo)[0];
    if (before && doc.odo < before.odo)
      out.push(`The odometer (${fmt(doc.odo, 0)} km) is lower than on ${dShort(before.date)} (${fmt(before.odo, 0)} km).`);
    else if (after && doc.odo > after.odo)
      out.push(`The odometer (${fmt(doc.odo, 0)} km) is higher than on the later entry from ${dShort(after.date)} (${fmt(after.odo, 0)} km).`);
    else if (before && doc.odo - before.odo > JUMP_KM && !doc.missed)
      out.push(`That's ${fmt(doc.odo - before.odo, 0)} km since ${dShort(before.date)}. Typo, or did you miss logging an entry? If so, switch on "Missed an entry before this".`);
  }
  const dup = findDuplicate(doc, others);
  if (dup) out.push(`This looks like a duplicate of the ${dup.type === 'charge' ? 'charge' : 'fill-up'} on ${dShort(dup.date)} (${dup.type === 'charge' ? fmt(dup.qty, 1) + ' kWh' : fmt(dup.qty, 2) + ' l'}, ${eur(dup.total)}).`);
  return out;
}
function findDuplicate(doc, others = S.entries.filter(x => x.id !== doc.id)) {
  const near = (a, b, tol) => a != null && b != null && Math.abs(a - b) <= tol;
  const dayGap = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
  return others.find(x => x.type === doc.type && near(x.qty, doc.qty, .011) && near(x.total, doc.total, .011) && dayGap(x.date, doc.date) <= 1) || null;
}
let ackSig = null;
function resetAck() { ackSig = null; $('saveBtn').textContent = 'Save'; $('saveBtn').classList.remove('warn'); }
$('form').addEventListener('input', () => { if (ackSig) { resetAck(); $('formMsg').textContent = ''; } });

$('form').addEventListener('submit', ev => {
  ev.preventDefault();
  const qty = num($('fQty').value), total = num($('fTotal').value);
  if (!qty || qty <= 0) return formMsg(fType === 'charge' ? 'Enter the kWh charged.' : 'Enter the litres.');
  if (total == null || total < 0) return formMsg('Enter the total you paid.');
  if (!$('fDate').value) return formMsg('Enter the date.');
  const unit = num($('fUnit').value);
  const old = editing ? S.entries.find(x => x.id === editing) : null;
  const doc = {
    id: editing || uid(), type: fType, date: $('fDate').value, time: /^\d\d:\d\d$/.test($('fTime').value) ? $('fTime').value : '', odo: km($('fOdo').value), qty, total,
    unit: unit ?? +(total / qty).toFixed(3), grade: fType === 'petrol' ? $('fGrade').value.trim() : '',
    station: $('fStation').value.trim(), full: fType === 'petrol' ? $('fFull').checked : false,
    note: $('fNote').value.trim(), missed: $('fMissed').checked,
    created: old?.created || new Date().toISOString(), updated: new Date().toISOString()
  };
  if (doc.odo && odoWasTrip != null && doc.odo === odoWasTrip) doc.odoSrc = 'trip';
  const warnable = doc.odoSrc === 'trip' ? {...doc, odo: null} : doc;
  const warns = checks(warnable);
  const sig = JSON.stringify([warns, doc.odo, doc.qty, doc.total, doc.date, doc.type]);
  if (warns.length && ackSig !== sig) {
    ackSig = sig;
    formMsg(warns.join(' ') + ' Check it, or tap Save anyway.', 'warn');
    $('saveBtn').textContent = 'Save anyway'; $('saveBtn').classList.add('warn');
    $('formMsg').scrollIntoView({behavior: 'smooth', block: 'center'});
    return;
  }
  const prev = S.entries;
  S.entries = editing ? S.entries.map(x => x.id === editing ? doc : x) : [...S.entries, doc];
  if (!persist()) { S.entries = prev; return; }
  const typedOdo = doc.odo;
  if (estimateOdos()) persist();
  closeSheet(); render();
  const fresh = S.entries.find(x => x.id === doc.id);
  toast(doc.type === 'charge' && !fresh?.odo ? 'Saved' : fresh?.odo ? (fresh.odoSrc === 'trip' && !typedOdo ? 'Saved. Km filled in from the trip log: ≈' + fmt(fresh.odo, 0) : 'Saved') : S.trips.length && doc.type === 'petrol' ? 'Saved. The km will be filled in at your next trip import.' : 'Saved. Add the km next time so the averages can use it.');
});
$('delBtn').addEventListener('click', () => {
  const b = $('delBtn');
  if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = 'Tap again to delete'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'Delete entry'; }, 4000); return; }
  S.entries = S.entries.filter(x => x.id !== editing); estimateOdos(); persist(); closeSheet(); render(); toast('Deleted');
});
$('fTotal').addEventListener('blur', autoUnit); $('fQty').addEventListener('blur', autoUnit);
function autoUnit() {
  const q = num($('fQty').value), t = num($('fTotal').value);
  if (q && t != null && !$('fUnit').value) $('fUnit').placeholder = (t / q).toFixed(3).replace(/0+$/, '').replace(/\.$/, '') + ' (auto)';
}

/* ---------------- charging prices ----------------
   Some charging apps (Waybler's history, for one) show kWh but no price. A saved price per
   charger fills in the cost for those. */
const words = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(w => w.length > 1);
const lastUsed = name => S.entries.filter(e => e.type === 'charge' && e.station === name).reduce((m, e) => e.date > m ? e.date : m, '');
function matchTariff(station) {
  if (!S.tariffs.length) return null;
  const st = words(station); if (!st.length) return null;
  const exact = S.tariffs.find(t => t.name.toLowerCase() === String(station).trim().toLowerCase()); if (exact) return exact;
  const scored = S.tariffs.map(t => { const tw = words(t.name); const shared = tw.filter(w => st.includes(w)).length;
    return {t, shared, ok: shared && (shared === st.length || shared === tw.length)}; }).filter(x => x.ok);
  if (!scored.length) return null;
  const best = Math.max(...scored.map(x => x.shared));
  // Several fit equally (e.g. the screen only shows the app name): take the one used most recently.
  return scored.filter(x => x.shared === best).sort((a, b) => lastUsed(b.t.name).localeCompare(lastUsed(a.t.name)))[0].t;
}
const round2 = v => Math.round(v * 100) / 100;
function saveTariff(name, price) {
  name = String(name || '').trim(); if (!name || !(price > 0)) return false;
  const i = S.tariffs.findIndex(t => t.name.toLowerCase() === name.toLowerCase());
  const t = {id: i >= 0 ? S.tariffs[i].id : uid(), name, price: +price};
  if (i >= 0) S.tariffs[i] = t; else S.tariffs.push(t);
  return persist();
}

/* ---------------- Claude ---------------- */
const receiptPrompt = () => `You read photos and screenshots of a car owner's fuel and charging records, usually from Germany. The car is ${({petrol: 'a petrol car', diesel: 'a diesel car', phev: 'a plug-in hybrid with a petrol engine', 'phev-diesel': 'a plug-in hybrid with a diesel engine', ev: 'a fully electric car'})[CT()]}. The images can include: a petrol station receipt (Tankquittung / Kassenbon), a charging receipt or charging-app screenshot (EnBW, Waybler, Plugsurfing, a city or workplace charger, etc.), and/or a photo of the car's dashboard showing the total odometer (Kilometerstand).
Rules:
- Return one item per fill-up or charging session. A charging app's history or session list can show several: return one item per listed session, or per listed day if the list is by day (use the day's total kWh and mention the session count in notes). Leave out month or period totals, chart values and rows with 0 kWh.
- A receipt plus a dashboard photo is one item: put the odometer on that item.
- German numbers use a comma as the decimal separator (1,849 = 1.849). Return plain JSON numbers with a dot.
- quantity = litres of fuel, or kWh charged. total = euros paid for the fuel or charging only, gross incl. MwSt. If the receipt has other items (snacks, car wash), leave them out of total and mention them in notes.
- unit_price = € per litre or € per kWh as printed. If no price or cost is shown (many charging apps' histories), use null for both. Never work out a price yourself.
- station = the charger or station name and location as shown, with the operator or app name in front if visible (e.g. "Waybler Backfabrik", "EnBW Schillingstr. 29").${S.tariffs.length ? `
- The owner has saved prices for these chargers: ${S.tariffs.map(t => JSON.stringify(t.name)).join(', ')}. If the image clearly belongs to one of them, use that exact name as station. If you can only tell the app or operator (e.g. just "Waybler"), return only that.` : ''}
- odometer = total km from a dashboard photo only. Never use a trip counter or the range. null if there is no dashboard photo.
- date as YYYY-MM-DD and time as HH:MM (24h) from the image. Do not guess anything that is not visible: use null.
Reply with only this JSON object, nothing else:
{"items":[{"type":"petrol"|"charge"|"unknown","date":string|null,"time":string|null,"station":string|null,"quantity":number|null,"unit_price":number|null,"total":number|null,"fuel_grade":string|null,"odometer":number|null,"notes":string|null}],"confidence":"high"|"medium"|"low","notes":string|null}`;
const DASH = `This is a photo of a car dashboard. Read the TOTAL odometer in km (not a trip counter, not the range). Reply with only JSON: {"odometer":number|null}`;

async function toJpegB64(file) {
  try {
    const bmp = await createImageBitmap(file);
    const s = Math.min(1, 1568 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
    return {type: 'image/jpeg', data: c.toDataURL('image/jpeg', .85).split(',')[1]};
  } catch {
    if (!/^image\/(jpeg|png|webp|gif)$/.test(file.type)) throw {code: 'format'};
    const data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(file); });
    return {type: file.type, data};
  }
}
async function askClaude(prompt, imgs, signal, maxTokens = 700) {
  const key = getKey(); if (!key) throw {code: 'nokey'};
  const content = imgs.map(i => ({type: 'image', source: {type: 'base64', media_type: i.type, data: i.data}}));
  content.push({type: 'text', text: prompt});
  let res;
  try {
    res = await fetch(API, {method: 'POST', signal, headers: {
      'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    }, body: JSON.stringify({model: S.model || 'claude-sonnet-5-5', max_tokens: maxTokens, messages: [{role: 'user', content}]})});
  } catch (e) { if (e.name === 'AbortError') throw e; throw {code: 'network'}; }
  if (!res.ok) { let m = ''; try { m = (await res.json()).error?.message || ''; } catch {} throw {code: res.status, message: m}; }
  const j = await res.json();
  return (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
}
const parseJSON = t => { const m = String(t).match(/\{[\s\S]*\}/); if (!m) throw {code: 'parse'}; return JSON.parse(m[0]); };
function claudeError(e) {
  if (e?.name === 'AbortError') return null;
  const c = e?.code;
  if (c === 'nokey') return 'Add your Claude API key in Settings first.';
  if (c === 'network') return 'No connection to Claude. Check your signal or enter it by hand.';
  if (c === 'format') return 'That photo format can\'t be read. Try a screenshot or JPEG.';
  if (c === 401) return 'Your API key was rejected. Check it in Settings.';
  if (c === 403) return 'This key isn\'t allowed to do that. Check it in Settings.';
  if (c === 429 || c === 529) return 'Claude is busy right now. Try again in a minute.';
  if (c === 400 && /credit/i.test(e.message || '')) return 'Your API credit is used up. Top up at platform.claude.com.';
  if (c === 404) return 'That model isn\'t available on your key. Pick the other one in Settings.';
  if (c === 'parse') return 'Couldn\'t make sense of the receipt. Try a sharper photo.';
  return 'Reading failed' + (e?.message ? ': ' + e.message : '') + '. Enter it by hand.';
}

function toEntry(it) {
  const e = {
    type: it.type === 'charge' ? 'charge' : 'petrol',
    date: /^\d{4}-\d{2}-\d{2}$/.test(it.date || '') ? it.date : today(),
    time: /^\d{1,2}:\d{2}/.test(it.time || '') ? String(it.time).slice(0, 5).padStart(5, '0') : '',
    odo: km(it.odometer), qty: num(it.quantity), total: num(it.total), unit: num(it.unit_price),
    grade: it.fuel_grade || '', station: String(it.station || '').trim(), full: true
  };
  if (e.qty && e.total == null && e.unit) e.total = round2(e.qty * e.unit);
  if (e.total && e.qty == null && e.unit) e.qty = +(e.total / e.unit).toFixed(2);
  const priced = e.total != null;
  if (e.type === 'charge' && !priced) {
    const t = matchTariff(e.station);
    if (t) { e.station = t.name; e.unit = t.price; if (e.qty) e.total = round2(e.qty * t.price); e.tariff = true; }
  }
  return {e, it, priced};
}

let readAbort = null;
$('pick').addEventListener('change', async ev => {
  const files = [...(ev.target.files || [])].slice(0, 3); ev.target.value = '';
  if (!files.length) return;
  closeSheet();
  const rImg = $('rImg'); try { rImg.style.backgroundImage = `url(${URL.createObjectURL(files[0])})`; } catch {}
  $('reading').hidden = false; readAbort = new AbortController();
  try {
    const imgs = await Promise.all(files.map(toJpegB64));
    const r = parseJSON(await askClaude(receiptPrompt(), imgs, readAbort.signal, 2500));
    const raw = Array.isArray(r.items) ? r.items : [r];
    const items = raw.map(toEntry).filter(x => x.e.qty > 0 || raw.length === 1);
    $('reading').hidden = true;
    if (!items.length) { toast('No fill-ups or charges found in that image.'); return; }
    if (items.length > 1) { openBatch(items, r); return; }
    const {e, it, priced} = items[0];
    const bits = ['Read by Claude' + (r.confidence ? ', ' + r.confidence + ' confidence' : '') + '. Check the numbers.'];
    if (it.type === 'unknown') bits.push('Not sure if this is fuel or charging.');
    if (e.type === 'charge' && !priced) bits.push(e.tariff ? `No price on the screen, so the cost uses your saved price for ${e.station} (€${fmt(e.unit, 3)}/kWh).` : 'No price on the screen. Enter the total, or pick a saved price below.');
    if (!e.odo && e.type === 'petrol') bits.push(S.trips.length ? 'Add the km, tap Read dash, or leave it empty to fill it in from your next trip import.' : 'Add the km, or tap Read dash.');
    for (const n of [it.notes, r.notes]) if (n) bits.push(String(n));
    delete e.tariff;
    const dup = findDuplicate(e);
    if (dup) bits.unshift(`Heads up: you already logged this on ${dShort(dup.date)}.`);
    openForm(e, bits.join(' '), r.confidence === 'low' || !!dup, !priced);
  } catch (err) {
    $('reading').hidden = true;
    const m = claudeError(err); if (m) toast(m);
  } finally { readAbort = null; }
});
/* ---- several entries from one screenshot ---- */
let batch = null, bTariff = null;
const sameDayDup = e => S.entries.find(x => x.type === e.type && x.date === e.date && Math.abs((x.qty || 0) - (e.qty || 0)) <= .051) || null;
function openBatch(items, r) {
  batch = items.map(({e, priced}) => { delete e.tariff; const dup = sameDayDup(e); return {e, priced, on: !dup && e.qty > 0, dup}; });
  const unpriced = batch.filter(b => !b.priced);
  bTariff = unpriced.length ? matchTariff(unpriced[0].e.station) : null;
  $('bUnit').value = bTariff ? bTariff.price : '';
  $('batchTitle').textContent = `${batch.length} ${batch.every(b => b.e.type === 'charge') ? 'charges' : 'entries'} found`;
  const dups = batch.filter(b => b.dup).length;
  $('batchNote').textContent = 'Read by Claude' + (r.confidence ? ', ' + r.confidence + ' confidence' : '') + '. Check the numbers, untick anything you don\'t want.'
    + (dups ? ` ${dups} ${dups === 1 ? 'is' : 'are'} already in your log and unticked.` : '') + (r.notes ? ' ' + r.notes : '');
  $('batchNote').classList.toggle('low', r.confidence === 'low');
  $('batchMsg').textContent = '';
  renderBatch(); showSheet('batchSheet');
}
function batchRows() {
  const u = num($('bUnit').value);
  return batch.map(b => {
    const e = {...b.e};
    if (!b.priced) { if (u > 0 && e.qty) { e.unit = u; e.total = round2(e.qty * u); } else { e.unit = null; e.total = null; }
      if (bTariff && u === bTariff.price) e.station = bTariff.name; }
    return {...b, e};
  });
}
function renderBatch() {
  const unpriced = batch.some(b => !b.priced);
  $('bPriceBox').hidden = !unpriced;
  if (unpriced) {
    tariffChips($('bTariffs'), bTariff && num($('bUnit').value) === bTariff.price ? bTariff : null, t => { bTariff = t; $('bUnit').value = t.price; renderBatch(); });
    $('bTariffs').hidden = !S.tariffs.length;
  }
  const rows = batchRows();
  $('bList').innerHTML = rows.map((b, i) => `<label class="brow${b.on ? '' : ' off'}">
    <input type="checkbox" data-i="${i}"${b.on ? ' checked' : ''}>
    <span class="bmain"><b>${dShort(b.e.date)}${b.e.time ? ' · ' + b.e.time : ''}</b><small>${esc(b.e.station || (b.e.type === 'charge' ? 'Charging' : 'Petrol'))}${b.dup ? ' · <i class="tag">already logged</i>' : ''}</small></span>
    <span class="bnum"><b>${b.e.type === 'charge' ? fmt(b.e.qty, 1) + ' kWh' : fmt(b.e.qty, 2) + ' l'}</b><small>${b.e.total != null ? eur(b.e.total) : 'no price'}</small></span>
  </label>`).join('');
  $('bList').querySelectorAll('input').forEach(c => c.addEventListener('change', () => { batch[+c.dataset.i].on = c.checked; renderBatch(); }));
  const n = rows.filter(b => b.on).length;
  $('batchSave').textContent = n ? `Save ${n} ${n === 1 ? 'entry' : 'entries'}` : 'Nothing selected';
  $('batchSave').disabled = !n;
}
$('bUnit').addEventListener('input', () => { renderBatch(); $('batchMsg').textContent = ''; });
$('batchClose').addEventListener('click', closeSheet);
$('batchSave').addEventListener('click', () => {
  const rows = batchRows().filter(b => b.on);
  if (rows.some(b => b.e.total == null)) { $('batchMsg').textContent = 'Some entries have no price. Pick a saved price or type the € per kWh.'; $('batchMsg').className = 'msg err'; return; }
  const now = new Date().toISOString();
  const docs = rows.map(({e}) => ({id: uid(), type: e.type, date: e.date, time: e.time || '', odo: e.odo || null, qty: e.qty, total: e.total,
    unit: e.unit ?? +(e.total / e.qty).toFixed(3), grade: e.type === 'petrol' ? e.grade : '', station: e.station, full: e.type === 'petrol',
    note: '', missed: false, created: now, updated: now}));
  const prev = S.entries; S.entries = [...S.entries, ...docs];
  if (!persist()) { S.entries = prev; return; }
  if (estimateOdos()) persist();
  closeSheet(); render(); batch = null;
  toast(`Saved ${docs.length} ${docs.length === 1 ? 'entry' : 'entries'}`);
});
$('rCancel').addEventListener('click', () => { readAbort?.abort(); $('reading').hidden = true; });

$('dashBtn').addEventListener('click', () => {
  if (!getKey()) return formMsg('Add your API key in Settings to read the dash. Or type the km.');
  if (!navigator.onLine) return formMsg('No signal. Type the km for now.');
  $('dashPick').click();
});
$('dashPick').addEventListener('change', async ev => {
  const f = ev.target.files?.[0]; ev.target.value = ''; if (!f) return;
  formMsg('Reading the odometer…', '');
  try {
    const r = parseJSON(await askClaude(DASH, [await toJpegB64(f)], undefined, 100));
    const k = km(r.odometer);
    if (k) { $('fOdo').value = k; formMsg('Odometer read: ' + fmt(k, 0) + ' km. Check it.', 'ok'); }
    else formMsg('Couldn\'t find the odometer in that photo. Type it instead.');
  } catch (err) { formMsg(claudeError(err) || ''); }
});

/* ---------------- settings ---------------- */
function fillSettings() {
  const k = getKey();
  $('apiKey').value = k; $('apiKey').type = 'password'; $('toggleKey').textContent = 'Show';
  $('model').value = S.model || 'claude-sonnet-5-5';
  $('carInput').value = S.car || '';
  typePicker($('cType'), $('cEngF'), $('cEng'), CT(), v => { S.carType = v; persist(); render(); toast('Car type saved'); });
  $('keyMsg').textContent = k ? 'Key saved on this phone.' : ''; $('keyMsg').className = 'msg' + (k ? ' ok' : '');
  $('backupInfo').textContent = S.lastBackup
    ? 'Last backup: ' + new Date(S.lastBackup).toLocaleDateString('en-GB', {day: 'numeric', month: 'short', year: 'numeric'}) + '. Your log lives only on this phone.'
    : 'No backup yet. Your log lives only on this phone, so save one to Google Drive now and then.';
  $('backupMsg').textContent = '';
  const sp = tripSpan();
  $('tripInfo').textContent = sp
    ? `${S.trips.length} trips from ${new Date(sp.first).toLocaleDateString('en-GB', {day: 'numeric', month: 'short', year: 'numeric'})} to ${new Date(sp.last).toLocaleDateString('en-GB', {day: 'numeric', month: 'short', year: 'numeric'})}.` + (S.tripImport ? ` Last import ${new Date(S.tripImport).toLocaleDateString('en-GB', {day: 'numeric', month: 'short'})}.` : '')
    : 'No trips yet. Import the trip data export from the myAudi app.';
  $('tripMsg').textContent = '';
  renderTariffList();
}
$('toggleKey').addEventListener('click', () => { const i = $('apiKey'); const show = i.type === 'password'; i.type = show ? 'text' : 'password'; $('toggleKey').textContent = show ? 'Hide' : 'Show'; });
$('saveKey').addEventListener('click', () => {
  const k = $('apiKey').value.trim(); const m = $('keyMsg');
  if (k && !/^sk-ant-/.test(k)) { m.textContent = 'That doesn\'t look like a Claude key (they start with sk-ant-).'; m.className = 'msg err'; return; }
  setKey(k); m.textContent = k ? 'Key saved on this phone.' : 'Key removed.'; m.className = 'msg ok'; render();
});
$('testKey').addEventListener('click', async () => {
  const m = $('keyMsg'); const k = $('apiKey').value.trim();
  if (!k) { m.textContent = 'Paste a key first.'; m.className = 'msg err'; return; }
  setKey(k); m.textContent = 'Testing…'; m.className = 'msg';
  try { await askClaude('Reply with the word OK.', [], undefined, 5); m.textContent = 'Key works. You\'re ready to scan.'; m.className = 'msg ok'; }
  catch (e) { m.textContent = claudeError(e) || 'Cancelled'; m.className = 'msg err'; return; }
  try { render(); } catch {}
});
$('pSeg').addEventListener('click', e => {
  const b = e.target.closest('button[data-p]'); if (!b) return;
  P = {kind: b.dataset.p, off: 0}; savePeriod(); render();
});
$('pPrev').addEventListener('click', () => { P.off--; render(); });
$('pNext').addEventListener('click', () => { P.off = Math.min(0, P.off + 1); render(); });
$('model').addEventListener('change', () => { S.model = $('model').value; persist(); toast('Model saved'); });
function renderTariffList() {
  $('tariffList').innerHTML = S.tariffs.length ? S.tariffs.map(t => `<div class="trow"><span><b>${esc(t.name)}</b><small>€${fmt(t.price, 3)} per kWh</small></span>
    <button type="button" class="icon-btn" data-del="${esc(t.id)}" aria-label="Remove ${esc(t.name)}"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>`).join('')
    : '<p class="muted small">None saved yet.</p>';
  $('tariffList').querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => {
    const t = S.tariffs.find(x => x.id === b.dataset.del); S.tariffs = S.tariffs.filter(x => x.id !== b.dataset.del); persist(); renderTariffList();
    if (t) toast('Removed ' + t.name);
  }));
}
$('tariffAdd').addEventListener('click', () => {
  const n = $('tName').value.trim(), p = num($('tPrice').value), m = $('tariffMsg');
  if (!n) { m.textContent = 'Give the charger a name, e.g. Waybler Backfabrik.'; m.className = 'msg err'; return; }
  if (!(p > 0 && p < 5)) { m.textContent = 'Enter the price per kWh in euros, e.g. 0,315.'; m.className = 'msg err'; return; }
  if (saveTariff(n, p)) { $('tName').value = ''; $('tPrice').value = ''; m.textContent = 'Saved.'; m.className = 'msg ok'; renderTariffList(); }
});
$('carInput').addEventListener('change', () => { S.car = $('carInput').value.trim(); persist(); render(); });
$('keyX').addEventListener('click', () => { try { localStorage.setItem('fuellog.hideKeyBanner', '1'); } catch {} $('keyBanner').hidden = true; });

/* ---- first run: name and type of car ---- */
function openSetup() {
  $('sName').value = S.car || '';
  $('setupMsg').textContent = '';
  setupType = typePicker($('sType'), $('sEngF'), $('sEng'), S.carType, () => { $('setupMsg').textContent = ''; });
  showSheet('setupSheet');
}
let setupType = () => null;
$('setupGo').addEventListener('click', () => {
  const t = setupType();
  if (!t) { $('setupMsg').textContent = 'Pick what the car runs on.'; $('setupMsg').className = 'msg err'; return; }
  S.car = $('sName').value.trim(); S.carType = t; persist();
  if (!hasFuel() && P.kind === 'tank') { P.kind = 'month'; savePeriod(); }
  closeSheet(); render();
  toast('All set. Tap the red camera to add your first entry.');
});

$('tripImportBtn').addEventListener('click', () => $('tripPick').click());
$('tripPick').addEventListener('change', async ev => {
  const files = [...(ev.target.files || [])]; ev.target.value = ''; if (!files.length) return;
  const m = $('tripMsg'); m.textContent = 'Reading…'; m.className = 'msg';
  try {
    let csvs = [];
    for (const f of files) {
      const buf = await f.arrayBuffer(), head = new Uint8Array(buf, 0, 4);
      if (head[0] === 0x50 && head[1] === 0x4b) csvs.push(...await unzipCsvs(buf));
      else csvs.push({name: f.name, text: new TextDecoder().decode(buf)});
    }
    const shortTerm = csvs.filter(c => !/long/i.test(c.name) && !/langzeit/i.test(c.name));
    const trips = (shortTerm.length ? shortTerm : csvs).flatMap(c => parseTripCsv(c.text));
    if (!trips.length) throw new Error('no journeys found. Is this the myAudi trip data export?');
    const before = JSON.stringify(S.trips);
    const r = mergeTrips(trips);
    S.tripImport = new Date().toISOString();
    const est = estimateOdos();
    if (!persist()) { S.trips = JSON.parse(before); return; }
    render(); fillSettings();
    m.textContent = `Imported ${trips.length} trips: ${r.added} new, ${trips.length - r.added - r.replaced} already known` + (r.replaced ? `, ${r.replaced} updated` : '') + '.' + (est ? ` Filled in or updated the km on ${est} fill-up${est === 1 ? '' : 's'}.` : '');
    m.className = 'msg ok';
  } catch (e) { m.textContent = 'Could not import: ' + (e.message || e); m.className = 'msg err'; }
});
$('tripWipe').addEventListener('click', () => {
  const b = $('tripWipe');
  if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = 'Tap again to delete trips'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'Delete trip log'; }, 4000); return; }
  S.trips = []; S.tripImport = null; persist(); render(); fillSettings(); b.textContent = 'Delete trip log'; delete b.dataset.sure; toast('Trip log deleted. Estimated km stay as they are.');
});

function stamp() { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
async function deliver(name, text, mime) {
  const file = new File([text], name, {type: mime});
  try { if (navigator.canShare?.({files: [file]})) { await navigator.share({files: [file], title: name}); return 'shared'; } }
  catch (e) { if (e.name === 'AbortError') return 'cancelled'; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  return 'downloaded';
}
async function backup() {
  const data = JSON.stringify({app: 'fuel-log', version: 1, exported: new Date().toISOString(), car: S.car, carType: S.carType, entries: S.entries, trips: S.trips, tariffs: S.tariffs}, null, 1);
  const r = await deliver('fuel-log-backup-' + stamp() + '.json', data, 'application/json');
  if (r === 'cancelled') return;
  S.lastBackup = new Date().toISOString(); persist(); render(); if (view === 'settings') fillSettings();
  $('backupMsg').textContent = r === 'shared' ? 'Backup handed over. Save it to Google Drive.' : 'Backup file saved to your downloads.'; $('backupMsg').className = 'msg ok';
  toast('Backup made');
}
$('exportJson').addEventListener('click', backup);
$('nagBackup').addEventListener('click', backup);
$('importBtn').addEventListener('click', () => $('importPick').click());
$('importPick').addEventListener('change', async ev => {
  const f = ev.target.files?.[0]; ev.target.value = ''; if (!f) return;
  const m = $('backupMsg');
  try {
    const j = JSON.parse(await f.text());
    const list = Array.isArray(j) ? j : j.entries;
    if (!Array.isArray(list)) throw new Error('not a Fuel Log backup');
    const clean = list.filter(e => e && (e.type === 'petrol' || e.type === 'charge') && num(e.qty) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(e.date || ''))
      .map(e => ({id: String(e.id || uid()), type: e.type, date: e.date, odo: km(e.odo), qty: num(e.qty), total: num(e.total) ?? 0, unit: num(e.unit),
        grade: String(e.grade || ''), station: String(e.station || ''), full: e.type === 'petrol' ? e.full !== false : false, note: String(e.note || ''), missed: !!e.missed, time: /^\d\d:\d\d$/.test(e.time || '') ? e.time : '', odoSrc: e.odoSrc === 'trip' ? 'trip' : '', created: e.created || new Date().toISOString()}));
    const byId = new Map(S.entries.map(e => [e.id, e])); let added = 0;
    for (const e of clean) { if (!byId.has(e.id)) added++; byId.set(e.id, e); }
    S.entries = [...byId.values()]; if (j.car && !S.entries.length) S.car = j.car;
    if (['petrol', 'diesel', 'phev', 'phev-diesel', 'ev'].includes(j.carType)) S.carType = j.carType;
    else if (!S.carType) S.carType = 'phev';
    let tr = null;
    if (Array.isArray(j.trips)) tr = mergeTrips(j.trips.filter(t => Array.isArray(t) && t.length >= 5 && typeof t[0] === 'string'));
    let tn = 0;
    if (Array.isArray(j.tariffs)) for (const t of j.tariffs) if (t && t.name && num(t.price) > 0 && !S.tariffs.some(x => x.name.toLowerCase() === String(t.name).toLowerCase())) { S.tariffs.push({id: String(t.id || uid()), name: String(t.name), price: num(t.price)}); tn++; }
    estimateOdos(); persist(); render(); if (view === 'settings') fillSettings();
    m.textContent = 'Restored ' + clean.length + ' entries (' + added + ' new)' + (tr ? ' and ' + j.trips.length + ' trips (' + tr.added + ' new)' : '') + (tn ? ', plus ' + tn + ' charging price' + (tn === 1 ? '' : 's') : '') + '.'; m.className = 'msg ok';
  } catch (e) { m.textContent = 'Could not read that file: ' + (e.message || e); m.className = 'msg err'; }
});
$('exportCsv').addEventListener('click', async () => {
  const h = ['date', 'time', 'type', 'odometer_km', 'odometer_estimated', 'quantity', 'unit', 'total_eur', 'unit_price_eur', 'full_tank', 'missed_entry_before', 'fuel', 'station', 'note'];
  const q = v => { v = v == null ? '' : String(v); return /[",\n;]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const rows = [...S.entries].sort((a, b) => String(a.date).localeCompare(b.date))
    .map(e => [e.date, e.time || '', e.type, e.odo ?? '', e.odoSrc === 'trip' ? 'yes' : '', e.qty, e.type === 'charge' ? 'kWh' : 'l', e.total, e.unit ?? '', e.type === 'petrol' ? (e.full ? 'yes' : 'no') : '', e.missed ? 'yes' : '', e.grade, e.station, e.note].map(q).join(','));
  await deliver('fuel-log-' + stamp() + '.csv', [h.join(','), ...rows].join('\n'), 'text/csv');
});
$('wipe').addEventListener('click', () => {
  const b = $('wipe');
  if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = 'Tap again: this can\'t be undone'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'Delete all entries'; }, 4000); return; }
  S.entries = []; persist(); render(); b.textContent = 'Delete all entries'; delete b.dataset.sure; toast('All entries deleted');
});

/* ---------------- install ---------------- */
let installEvt = null;
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
function showInstall() {
  let hidden = false; try { hidden = localStorage.getItem('fuellog.hideInstall') === '1'; } catch {}
  if (standalone() || hidden) { $('installBanner').hidden = true; return; }
  $('installBanner').hidden = false;
  $('installBtn').hidden = !installEvt;
  $('installHow').textContent = installEvt ? 'Full screen, works offline' : isIOS ? 'Tap Share, then Add to Home Screen' : 'Tap ⋮ in Chrome, then Install app';
}
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; showInstall(); });
addEventListener('appinstalled', () => { installEvt = null; $('installBanner').hidden = true; });
$('installBtn').addEventListener('click', async () => {
  if (!installEvt) return; installEvt.prompt();
  try { const r = await installEvt.userChoice; if (r.outcome === 'accepted') $('installBanner').hidden = true; } catch {}
  installEvt = null; showInstall();
});
$('installX').addEventListener('click', () => { try { localStorage.setItem('fuellog.hideInstall', '1'); } catch {} $('installBanner').hidden = true; });

/* ---------------- updates ----------------
   The installed app can keep running an old copy for a long time. On opening (and whenever it
   comes back to the screen) it asks the server which version is live, and offers to switch. */
const VERSION = 12;
async function liveVersion() {
  const r = await fetch('sw.js?check=' + Date.now(), {cache: 'no-store'});
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const m = (await r.text()).match(/fuellog-v(\d+)/);
  return m ? +m[1] : null;
}
async function applyUpdate() {
  $('updBanner').hidden = true; toast('Updating…');
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.update().catch(() => {});
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
  } catch {}
  location.reload();
}
let lastCheck = 0;
async function checkUpdate(manual) {
  if (!navigator.onLine || location.protocol === 'file:') { if (manual) setUpdMsg('No signal. Try again when you\'re online.', 'err'); return; }
  if (!manual && Date.now() - lastCheck < 6e5) return;   // at most every 10 minutes on its own
  lastCheck = Date.now();
  try {
    const v = await liveVersion();
    if (v && v > VERSION) {
      $('updText').textContent = `Version ${v} is ready (you have ${VERSION})`;
      $('updBanner').hidden = false;
      if (manual) { setUpdMsg(`Version ${v} is available. Updating…`, 'ok'); applyUpdate(); }
    } else if (manual) setUpdMsg(`You're on the latest version (${VERSION}).`, 'ok');
  } catch (e) { if (manual) setUpdMsg('Could not check: ' + (e.message || e), 'err'); }
}
function setUpdMsg(t, cls) { const m = $('updMsg'); m.textContent = t; m.className = 'msg ' + cls; }
$('updBtn').addEventListener('click', applyUpdate);
$('checkUpd').addEventListener('click', () => checkUpdate(true));
$('appVersion').textContent = 'Version ' + VERSION;
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate(false); });

/* ---------------- start ---------------- */
load(); if (estimateOdos()) persist(); render(); showInstall();
if (!S.carType) openSetup();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  addEventListener('load', () => navigator.serviceWorker.register('sw.js', {updateViaCache: 'none'}).catch(() => {}));
}
setTimeout(() => checkUpdate(false), 1500);
})();
