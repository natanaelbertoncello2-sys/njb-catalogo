// Escáner de documentos: detección de la hoja en vivo sobre la cámara y pantalla para ajustar
// esquinas y bordes (con lupa y zoom), elegir el acabado (mejorado, original, gris, blanco y negro),
// girar y guardar la hoja enderezada como si saliera de un escáner.
import { $, $$ } from './ui.js';
import { makeCanvas, canvasToBlob } from './process.js';

const WORK_SIDE = 1800;   // foto en pantalla
const SRC_SIDE = 4000;    // máximo que se procesa (más no aporta y pesa en el celular)
const OUT_SIDE = 3508;    // lado mayor de la hoja guardada (A4 a 300 ppp)
const PREVIEW_SIDE = 1600;
const THUMB_SIDE = 180;
const LIVE_SIDE = 360;    // cuadro de la cámara que se analiza en vivo

export const SCAN_FILTERS = [
  { key: 'color', label: 'Mejorado' },
  { key: 'original', label: 'Original' },
  { key: 'gray', label: 'Gris' },
  { key: 'bw', label: 'B y N' },
];

/* ---------- worker ---------- */

let worker = null;
let seq = 0;
const jobs = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker('js/scan-worker.js');
  worker.onmessage = (ev) => {
    const { id, result, error } = ev.data;
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    if (error) job.reject(new Error(error)); else job.resolve(result);
  };
  worker.onerror = (ev) => {
    const err = new Error(ev.message || 'Falló el motor del escáner');
    for (const j of jobs.values()) j.reject(err);
    jobs.clear();
    worker.terminate();
    worker = null;
  };
  return worker;
}
function job(msg, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    jobs.set(id, { resolve, reject });
    getWorker().postMessage({ ...msg, id }, transfer);
  });
}
// Empieza a descargar el motor apenas se activa el modo, así la primera hoja no espera.
export function warmScan() { getWorker().postMessage({ warm: true }); }

/* ---------- geometría ---------- */

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

function quadOk(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const p = q[i], a = q[(i + 3) % 4], b = q[(i + 1) % 4];
    const cross = (p[0] - a[0]) * (b[1] - p[1]) - (p[1] - a[1]) * (b[0] - p[0]);
    if (Math.abs(cross) < 1e-6 || (sign && Math.sign(cross) !== sign)) return false;
    sign = Math.sign(cross);
    if (dist(p, b) < 12) return false;
  }
  return true;
}

/* ================================================================== */
/* En vivo: contorno de la hoja sobre la cámara                        */
/* ================================================================== */

const live = {
  on: false, busy: false, timer: 0, video: null, svg: null, onUpdate: null, canvas: null,
  quad: null, last: null, misses: 0, stableSince: 0, holdUntil: 0,
  // paused(): true mientras no hay que buscar hojas (escribiendo, con un menú abierto...).
  paused: null, wasPaused: false,
  // Después de sacar una hoja la captura automática se «desarma» hasta que la hoja cambie
  // (se saca, se mueve o se pone otra): así no se repite la misma página.
  armed: true, captured: null,
};

// overlay: el contenedor que coincide exactamente con el video en pantalla.
// onUpdate({ quad, progress }): quad normalizado 0..1 (o null); progress 0..1 = cuánto lleva quieta.
export function startLiveScan(video, overlay, onUpdate, { paused } = {}) {
  live.video = video;
  live.onUpdate = onUpdate;
  live.paused = paused || null;
  if (!live.svg) {
    live.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    live.svg.classList.add('scan-live');
    live.svg.innerHTML = '<polygon class="fill"/><polygon class="edge"/><g class="corners"></g>';
    for (let i = 0; i < 4; i++) live.svg.querySelector('.corners').append(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
  }
  overlay.append(live.svg);
  live.canvas ??= makeCanvas(LIVE_SIDE, LIVE_SIDE);
  if (live.on) return;
  live.on = true;
  resetLiveScan(800);
  warmScan();
  tick();
}

export function stopLiveScan() {
  live.on = false;
  live.wasPaused = false;
  clearTimeout(live.timer);
  live.quad = live.last = null;
  live.svg?.remove();
}

// Vuelve a empezar (p. ej. al volver de guardar una hoja): no dispara la captura automática
// durante holdMs, así no se repite la misma hoja enseguida.
export function resetLiveScan(holdMs = 0) {
  live.quad = live.last = null;
  live.misses = 0;
  live.stableSince = 0;
  live.holdUntil = Date.now() + holdMs;
  drawLive(0);
}

export const liveQuad = () => (live.quad ? live.quad.map((p) => [...p]) : null);

// Se acaba de sacar la hoja que se ve: no volver a sacarla sola.
export function markLiveCaptured() {
  live.captured = liveQuad();
  live.armed = !live.captured;
  live.stableSince = 0;
}
// Volver a permitir la captura automática (p. ej. después de «Repetir»).
export function armLiveScan() { live.armed = true; live.captured = null; live.stableSince = 0; }

function tick() {
  if (!live.on) return;
  live.timer = setTimeout(tick, 90);
  const v = live.video;
  if (document.hidden || live.paused?.()) {
    // En pausa: nada de contorno ni de captura automática.
    if (!live.wasPaused) {
      live.wasPaused = true;
      resetLiveScan(0);
      live.onUpdate?.({ quad: null, progress: 0, armed: live.armed, paused: true });
    }
    return;
  }
  if (live.wasPaused) {
    // Al volver (se cerró el teclado o el menú) espera un poco antes de poder disparar sola.
    live.wasPaused = false;
    resetLiveScan(1500);
    live.onUpdate?.({ quad: null, progress: 0, armed: live.armed, paused: false });
  }
  if (live.busy || !v.videoWidth || v.readyState < 2 || !live.svg.isConnected || !live.svg.parentElement.offsetWidth) return;
  const k = LIVE_SIDE / Math.max(v.videoWidth, v.videoHeight);
  const w = Math.round(v.videoWidth * k), h = Math.round(v.videoHeight * k);
  const c = live.canvas;
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(v, 0, 0, w, h);
  const image = ctx.getImageData(0, 0, w, h);
  live.busy = true;
  job({ op: 'detect', image }, [image.data.buffer])
    .then((r) => { if (!live.wasPaused) onLive(r?.quad ? r.quad.map(([x, y]) => [x / w, y / h]) : null); })
    .catch(() => {})
    .finally(() => { live.busy = false; });
}

function onLive(q) {
  if (!live.on) return;
  const now = Date.now();
  if (!q) {
    // Unos cuadros sin verla (reflejo, movimiento) no borran el contorno de golpe.
    if (++live.misses >= 4) { live.quad = live.last = null; live.stableSince = 0; }
  } else {
    live.misses = 0;
    const moved = live.last ? Math.max(...q.map((p, i) => dist(p, live.last[i]))) : 1;
    live.last = q;
    // Suavizado: el contorno sigue a la hoja sin temblar; si saltó lejos, se va directo.
    if (live.quad && moved < 0.08) live.quad = live.quad.map((p, i) => [p[0] * 0.45 + q[i][0] * 0.55, p[1] * 0.45 + q[i][1] * 0.55]);
    else live.quad = q;
    if (moved < 0.015) { if (!live.stableSince) live.stableSince = now; } else live.stableSince = 0;
  }
  if (!live.armed) {
    // Se rearma cuando ya no está la hoja que se sacó, o cuando lo que se ve es otra posición.
    const gone = !live.quad && live.misses >= 4;
    const changed = live.quad && live.captured && Math.max(...live.quad.map((p, i) => dist(p, live.captured[i]))) > 0.12;
    if (gone || changed) armLiveScan();
  }
  const progress = live.armed && live.quad && live.stableSince && now >= live.holdUntil
    ? Math.min(1, (now - Math.max(live.stableSince, live.holdUntil)) / 1100) : 0;
  drawLive(progress);
  live.onUpdate?.({ quad: liveQuad(), progress, armed: live.armed });
}

function drawLive(progress) {
  const svg = live.svg;
  if (!svg) return;
  const box = svg.parentElement;
  const W = box?.offsetWidth || 1, H = box?.offsetHeight || 1;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const q = live.quad;
  svg.classList.toggle('found', !!q);
  svg.classList.toggle('ready', progress >= 1);
  svg.style.setProperty('--p', progress.toFixed(2));
  if (!q) return;
  const pts = q.map(([x, y]) => [x * W, y * H]);
  const attr = pts.map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' ');
  svg.querySelector('.fill').setAttribute('points', attr);
  svg.querySelector('.edge').setAttribute('points', attr);
  // Escuadras en las esquinas (como en un escáner).
  const L = Math.min(W, H) * 0.05;
  svg.querySelectorAll('.corners path').forEach((path, i) => {
    const p = pts[i], a = pts[(i + 3) % 4], b = pts[(i + 1) % 4];
    const ua = [(a[0] - p[0]) / dist(a, p), (a[1] - p[1]) / dist(a, p)], ub = [(b[0] - p[0]) / dist(b, p), (b[1] - p[1]) / dist(b, p)];
    path.setAttribute('d', `M${p[0] + ua[0] * L},${p[1] + ua[1] * L}L${p[0]},${p[1]}L${p[0] + ub[0] * L},${p[1] + ub[1] * L}`);
  });
}

/* ================================================================== */
/* Pantalla del escáner                                                */
/* ================================================================== */

const st = {
  opts: null, session: 0, step: 'crop', busy: false,
  img: null, bmp: null, w: 0, h: 0, srcW: 0, srcH: 0, key: null,
  quad: null, auto: null, touched: false, detecting: false, found: null,
  filter: 'color', rot: 0, result: null, resultKey: '', thumbs: new Map(),
  view: null, layout: null, drag: null,
};

// opts: {
//   blob,                         foto a escanear
//   hint,                         contorno visto en vivo (normalizado) para mostrar algo al instante
//   initial: {quad, filter, rot}, para volver a ajustar una hoja ya escaneada (quad normalizado)
//   filter,                       acabado por defecto
//   doneLabel, retakeLabel,       textos de los botones
//   onDone({blob, w, h, scan}),   la hoja lista (scan = {quad normalizado, filter, rot})
//   onFilter(key),                recordar el acabado elegido
//   onRetake(), onClose()
// }
export async function openScan(opts) {
  bindOnce();
  const session = ++st.session;
  st.opts = opts;
  Object.assign(st, {
    step: 'crop', busy: true, quad: null, auto: null, touched: false, detecting: false, found: null, error: null,
    filter: opts.initial?.filter || opts.filter || 'color', rot: opts.initial?.rot || 0,
    result: null, resultKey: '', view: null, layout: null, drag: null,
  });
  st.thumbs.clear();
  st.bmp?.close?.();
  st.bmp = null;
  st.img = null;
  $('#scDone').textContent = opts.doneLabel || 'Agregar a la bandeja';
  $$('.sc-retake').forEach((b) => { b.textContent = opts.retakeLabel || 'Repetir'; });
  busy('Abriendo foto…');
  render();

  const bmp = await createImageBitmap(opts.blob);
  if (session !== st.session) { bmp.close?.(); return; }
  st.bmp = bmp;
  const s = Math.min(1, WORK_SIDE / Math.max(bmp.width, bmp.height));
  st.w = Math.round(bmp.width * s);
  st.h = Math.round(bmp.height * s);
  st.img = makeCanvas(st.w, st.h);
  st.img.getContext('2d').drawImage(bmp, 0, 0, st.w, st.h);

  const k = Math.min(1, SRC_SIDE / Math.max(bmp.width, bmp.height));
  st.srcW = Math.round(bmp.width * k);
  st.srcH = Math.round(bmp.height * k);
  const src = makeCanvas(st.srcW, st.srcH);
  const sctx = src.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(bmp, 0, 0, st.srcW, st.srcH);
  const image = sctx.getImageData(0, 0, st.srcW, st.srcH);
  src.width = src.height = 1; // libera memoria en Safari

  const toView = (q) => q.map(([x, y]) => [x * st.w, y * st.h]);
  if (opts.initial?.quad) { st.quad = toView(opts.initial.quad); st.touched = true; }
  else if (opts.hint) st.quad = toView(opts.hint);
  st.detecting = !opts.initial?.quad;
  st.busy = false;
  busy(st.quad ? null : 'Buscando la hoja…');
  render();

  st.key = `${session}`;
  const slow = setTimeout(() => { if (st.detecting && session === st.session) busy(st.quad ? null : 'Preparando el escáner (solo la primera vez)…'); }, 2500);
  try {
    const r = await job({ op: 'load', key: st.key, image }, [image.data.buffer]);
    if (session !== st.session) return;
    st.found = !!r.quad;
    if (r.quad) {
      st.auto = r.quad.map(([x, y]) => [x / st.srcW * st.w, y / st.srcH * st.h]);
      if (!st.touched) st.quad = st.auto.map((p) => [...p]);
    }
  } catch (err) {
    if (session !== st.session) return;
    st.found = false;
    st.error = err.message;
  } finally {
    clearTimeout(slow);
    if (session === st.session) {
      st.detecting = false;
      if (!st.quad) st.quad = insetQuad(0.08);
      busy(null);
      render();
    }
  }
}

const insetQuad = (f) => [[st.w * f, st.h * f], [st.w * (1 - f), st.h * f], [st.w * (1 - f), st.h * (1 - f)], [st.w * f, st.h * (1 - f)]];
const srcQuad = () => st.quad.map(([x, y]) => [x / st.w * st.srcW, y / st.h * st.srcH]);
const normQuad = () => st.quad.map(([x, y]) => [x / st.w, y / st.h]);

function busy(text) {
  $('#scBusy').classList.toggle('hidden', !text);
  if (text) $('#scBusyText').textContent = text;
}

function close() {
  st.session++;
  if (st.key) job({ op: 'free', key: st.key }).catch(() => {});
  st.key = null;
  st.bmp?.close?.();
  st.bmp = null;
  st.img = null;
  st.result = null;
  st.thumbs.clear();
}

/* ---------- paso 2: resultado ---------- */

async function renderJob(maxSide, filter = st.filter) {
  const r = await job({ op: 'render', key: st.key, quad: srcQuad(), filter, rot: st.rot, maxSide });
  const c = makeCanvas(r.image.width, r.image.height);
  c.getContext('2d').putImageData(r.image, 0, 0);
  return c;
}

async function showResult() {
  if (!quadOk(st.quad) || st.detecting || !st.key) return;
  st.step = 'result';
  render();
  await refreshResult();
}

let resultSeq = 0;
async function refreshResult({ thumbs = true } = {}) {
  const my = ++resultSeq;
  busy('Enderezando la hoja…');
  try {
    const c = await renderJob(PREVIEW_SIDE);
    if (my !== resultSeq || st.step !== 'result') return;
    st.result = c;
    busy(null);
    draw();
    if (thumbs) {
      for (const f of SCAN_FILTERS) {
        const t = await renderJob(THUMB_SIDE, f.key);
        if (my !== resultSeq) return;
        st.thumbs.set(f.key, t);
        renderFilters();
      }
    }
  } catch (err) {
    if (my !== resultSeq) return;
    busy(null);
    setStatus('No se pudo enderezar la hoja: ' + err.message, 'warn');
  }
}

async function finish() {
  if (st.busy) return;
  st.busy = true;
  busy('Guardando la hoja…');
  render();
  try {
    const c = await renderJob(OUT_SIDE);
    const blob = await canvasToBlob(c, 'image/jpeg', 0.92);
    const res = { blob, w: c.width, h: c.height, scan: { quad: normQuad(), filter: st.filter, rot: st.rot } };
    c.width = c.height = 1;
    st.busy = false;
    busy(null);
    const opts = st.opts;
    close();
    await opts.onDone(res);
  } catch (err) {
    st.busy = false;
    busy(null);
    render();
    setStatus('No se pudo guardar la hoja: ' + err.message, 'warn');
  }
}

/* ---------- interfaz ---------- */

function setStatus(text, kind = '') {
  const s = $('#scStatus');
  s.className = 'ms-status' + (kind ? ' ' + kind : '');
  s.textContent = text;
}

function render() {
  const crop = st.step === 'crop';
  $('#scTitle').textContent = crop ? 'Ajustá la hoja' : 'Escaneo';
  $('#scAuto').classList.toggle('hidden', !crop);
  $('#scFull').classList.toggle('hidden', !crop);
  $('#scAuto').disabled = st.busy || st.detecting || !st.auto;
  $('#scFull').disabled = st.busy || !st.img;
  $('#scCropRow').classList.toggle('hidden', !crop);
  $('#scFilters').classList.toggle('hidden', crop);
  $('#scTools').classList.toggle('hidden', crop);
  $('#scDoneRow').classList.toggle('hidden', crop);
  const ok = !!st.quad && quadOk(st.quad);
  $('#scNext').disabled = st.busy || st.detecting || !ok || !st.key;
  $('#scDone').disabled = st.busy;
  if (crop) {
    if (st.detecting) setStatus(st.quad ? 'Ajustando los bordes…' : '');
    else if (!ok && st.quad) setStatus('Las esquinas se cruzan: acomodalas para que formen la hoja.', 'warn');
    else if (st.error && !st.found) setStatus(st.error + '. Marcá las esquinas a mano.', 'warn');
    else if (st.found || st.touched) setStatus('Arrastrá las esquinas o los bordes si hace falta. Pellizcá para ver de cerca.', 'ok');
    else setStatus('No encontré los bordes: arrastrá las esquinas hasta las puntas de la hoja.', 'warn');
  } else {
    setStatus('');
    renderFilters();
  }
  draw();
}

function renderFilters() {
  $$('#scFilters button').forEach((b) => {
    b.classList.toggle('on', b.dataset.f === st.filter);
    const t = st.thumbs.get(b.dataset.f);
    const slot = b.querySelector('.sc-thumb');
    if (t && slot.firstChild !== t) { slot.replaceChildren(t); }
  });
}

function draw() {
  const c = $('#scCanvas');
  if (!c.clientWidth) return;
  const dpr = devicePixelRatio || 1;
  c.width = c.clientWidth * dpr;
  c.height = c.clientHeight * dpr;
  const W = c.clientWidth, H = c.clientHeight;
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (st.step === 'result') { drawResult(ctx, W, H); return; }
  if (!st.img) return;
  const s0 = Math.min((W - 32) / st.w, (H - 32) / st.h);
  if (!st.view || st.view.W !== W || st.view.H !== H) st.view = { W, H, s0, z: 1, x: (W - st.w * s0) / 2, y: (H - st.h * s0) / 2 };
  const v = st.view;
  const s = v.s0 * v.z;
  st.layout = { s, x: v.x, y: v.y };
  ctx.save();
  ctx.translate(v.x, v.y);
  ctx.scale(s, s);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(v.z > 1.05 && st.bmp ? st.bmp : st.img, 0, 0, st.w, st.h);
  drawQuad(ctx, 1 / s);
  ctx.restore();
  if (st.drag?.loupe) drawLoupe();
  const zb = $('#scZoom');
  zb.classList.toggle('hidden', v.z < 1.05);
  zb.textContent = `${v.z.toFixed(1).replace('.', ',')}× · ver todo`;
}

// u = px de imagen por punto de pantalla.
function drawQuad(ctx, u) {
  const q = st.quad;
  if (!q) return;
  const ok = quadOk(q);
  // Lo que queda afuera de la hoja, oscurecido.
  ctx.beginPath();
  ctx.rect(-st.w, -st.h, st.w * 3, st.h * 3);
  ctx.moveTo(...q[0]); for (let i = 1; i < 4; i++) ctx.lineTo(...q[i]); ctx.closePath();
  ctx.fillStyle = 'rgba(0,0,0,.55)';
  ctx.fill('evenodd');
  const color = ok ? '#2ec4d6' : '#ff5d6c';
  ctx.beginPath();
  ctx.moveTo(...q[0]); for (let i = 1; i < 4; i++) ctx.lineTo(...q[i]); ctx.closePath();
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(0,0,0,.5)'; ctx.lineWidth = 5 * u; ctx.stroke();
  ctx.strokeStyle = color; ctx.lineWidth = 2.5 * u; ctx.stroke();
  const active = st.drag?.target;
  // Bordes: una barrita en el medio de cada lado (para correr el lado entero).
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], m = mid(a, b);
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const on = active?.kind === 'edge' && active.i === i;
    ctx.save();
    ctx.translate(...m); ctx.rotate(ang);
    ctx.beginPath();
    const bw = 30 * u, bh = 9 * u;
    if (ctx.roundRect) ctx.roundRect(-bw / 2, -bh / 2, bw, bh, bh / 2); else ctx.rect(-bw / 2, -bh / 2, bw, bh);
    ctx.fillStyle = on ? color : '#fff';
    ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 6;
    ctx.fill();
    ctx.restore();
  }
  // Esquinas.
  q.forEach(([x, y], i) => {
    const on = active?.kind === 'corner' && active.i === i;
    ctx.beginPath(); ctx.arc(x, y, (on ? 20 : 15) * u, 0, Math.PI * 2);
    ctx.fillStyle = on ? 'rgba(46,196,214,.35)' : 'rgba(255,255,255,.18)'; ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.5 * u; ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y, 3.5 * u, 0, Math.PI * 2);
    ctx.fillStyle = color; ctx.fill();
  });
}

function drawResult(ctx, W, H) {
  const r = st.result;
  if (!r) return;
  const pad = 18;
  const s = Math.min((W - pad * 2) / r.width, (H - pad * 2) / r.height);
  const w = r.width * s, h = r.height * s, x = (W - w) / 2, y = (H - h) / 2;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,.7)'; ctx.shadowBlur = 24; ctx.shadowOffsetY = 6;
  ctx.fillStyle = '#fff'; ctx.fillRect(x, y, w, h);
  ctx.restore();
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(r, x, y, w, h);
}

// Lupa sobre el dedo para ubicar la esquina justo en la punta de la hoja.
function drawLoupe() {
  const lp = $('#scLoupe');
  const { screen, img } = st.drag.loupe;
  const size = 120, zoom = 2.5;
  lp.style.left = Math.min(Math.max(0, screen[0] - size / 2), st.view.W - size) + 'px';
  // Arriba del dedo; si no entra, abajo.
  lp.style.top = (screen[1] - size - 50 >= 0 ? screen[1] - size - 50 : screen[1] + 50) + 'px';
  lp.classList.remove('hidden');
  const ctx = lp.getContext('2d');
  const k = lp.width / size;
  const s = st.layout.s * zoom * k;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, lp.width, lp.height);
  const src = st.bmp || st.img;
  ctx.setTransform(s, 0, 0, s, lp.width / 2 - img[0] * s, lp.height / 2 - img[1] * s);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, src.width, src.height, 0, 0, st.w, st.h);
  ctx.strokeStyle = quadOk(st.quad) ? '#2ec4d6' : '#ff5d6c';
  ctx.lineWidth = 1.5 / (st.layout.s * zoom);
  ctx.beginPath(); ctx.moveTo(...st.quad[0]); for (let i = 1; i < 4; i++) ctx.lineTo(...st.quad[i]); ctx.closePath(); ctx.stroke();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * k;
  ctx.beginPath();
  ctx.moveTo(lp.width / 2 - 10 * k, lp.height / 2); ctx.lineTo(lp.width / 2 + 10 * k, lp.height / 2);
  ctx.moveTo(lp.width / 2, lp.height / 2 - 10 * k); ctx.lineTo(lp.width / 2, lp.height / 2 + 10 * k);
  ctx.stroke();
}

/* ---------- zoom ---------- */

const MAX_ZOOM = 8;
function clampView() {
  const v = st.view;
  const iw = st.w * v.s0 * v.z, ih = st.h * v.s0 * v.z;
  v.x = iw <= v.W ? (v.W - iw) / 2 : Math.min(16, Math.max(v.W - iw - 16, v.x));
  v.y = ih <= v.H ? (v.H - ih) / 2 : Math.min(16, Math.max(v.H - ih - 16, v.y));
}
function zoomAt(sx, sy, z, from = st.view) {
  const v = st.view;
  const ix = (sx - from.x) / (v.s0 * from.z), iy = (sy - from.y) / (v.s0 * from.z);
  v.z = Math.min(MAX_ZOOM, Math.max(1, z));
  v.x = sx - ix * v.s0 * v.z;
  v.y = sy - iy * v.s0 * v.z;
  clampView();
}
function resetZoom() { if (!st.view) return; st.view.z = 1; clampView(); draw(); }

/* ---------- gestos ---------- */

const ptrs = new Map();
let pinch = null;
let lastTap = null;

function screenOf(ev) {
  const b = $('#scCanvas').getBoundingClientRect();
  return [ev.clientX - b.left, ev.clientY - b.top];
}
const toImg = ([sx, sy]) => [(sx - st.layout.x) / st.layout.s, (sy - st.layout.y) / st.layout.s];
const clampImg = ([x, y]) => [Math.min(st.w, Math.max(0, x)), Math.min(st.h, Math.max(0, y))];

function hit(p) {
  const grab = 34 / st.layout.s;
  let best = null, bd = grab;
  st.quad.forEach((q, i) => { const d = dist(q, p); if (d < bd) { bd = d; best = { kind: 'corner', i }; } });
  if (best) return best;
  for (let i = 0; i < 4; i++) {
    const d = dist(mid(st.quad[i], st.quad[(i + 1) % 4]), p);
    if (d < bd) { bd = d; best = { kind: 'edge', i }; }
  }
  return best;
}

function bindGestures() {
  const c = $('#scCanvas');
  c.addEventListener('wheel', (ev) => {
    if (st.step !== 'crop' || !st.view) return;
    ev.preventDefault();
    const [sx, sy] = screenOf(ev);
    zoomAt(sx, sy, st.view.z * (ev.deltaY < 0 ? 1.2 : 1 / 1.2));
    draw();
  }, { passive: false });

  c.addEventListener('pointerdown', (ev) => {
    if (st.step !== 'crop' || !st.layout || !st.quad || st.busy) return;
    c.setPointerCapture(ev.pointerId);
    ptrs.set(ev.pointerId, screenOf(ev));
    if (ptrs.size === 2) {
      st.drag = null;
      $('#scLoupe').classList.add('hidden');
      const [a, b] = [...ptrs.values()];
      pinch = { d: Math.max(1, dist(a, b)), mid: mid(a, b), from: { ...st.view } };
      draw();
      return;
    }
    if (ptrs.size > 2) return;
    const screen = screenOf(ev);
    const img = toImg(screen);
    const target = hit(img);
    st.drag = { start: { screen, img }, target, orig: st.quad.map((p) => [...p]), view: { ...st.view }, moved: false };
    if (target) draw();
  });

  c.addEventListener('pointermove', (ev) => {
    if (ptrs.has(ev.pointerId)) ptrs.set(ev.pointerId, screenOf(ev));
    if (pinch && ptrs.size >= 2) {
      const [a, b] = [...ptrs.values()];
      const m = mid(a, b);
      zoomAt(pinch.mid[0], pinch.mid[1], pinch.from.z * dist(a, b) / pinch.d, pinch.from);
      st.view.x += m[0] - pinch.mid[0];
      st.view.y += m[1] - pinch.mid[1];
      clampView();
      draw();
      return;
    }
    const d = st.drag;
    if (!d) return;
    const screen = screenOf(ev);
    if (!d.moved && dist(screen, d.start.screen) < 4) return;
    d.moved = true;
    if (!d.target) {
      // Nada agarrado: mover la foto ampliada.
      st.view.x = d.view.x + screen[0] - d.start.screen[0];
      st.view.y = d.view.y + screen[1] - d.start.screen[1];
      clampView();
      draw();
      return;
    }
    const img = toImg(screen);
    const delta = [img[0] - d.start.img[0], img[1] - d.start.img[1]];
    st.touched = true;
    if (d.target.kind === 'corner') {
      const p = clampImg([d.orig[d.target.i][0] + delta[0], d.orig[d.target.i][1] + delta[1]]);
      st.quad[d.target.i] = p;
      d.loupe = { screen, img: p };
    } else {
      // El lado entero se corre perpendicular a sí mismo (agrandar o achicar la hoja de ese lado).
      const i = d.target.i, j = (i + 1) % 4;
      const a = d.orig[i], b = d.orig[j], len = Math.max(1e-6, dist(a, b));
      const n = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
      const t = delta[0] * n[0] + delta[1] * n[1];
      st.quad[i] = clampImg([a[0] + n[0] * t, a[1] + n[1] * t]);
      st.quad[j] = clampImg([b[0] + n[0] * t, b[1] + n[1] * t]);
      d.loupe = { screen, img: mid(st.quad[i], st.quad[j]) };
    }
    draw();
  });

  const end = (ev) => {
    ptrs.delete(ev.pointerId);
    if (pinch) { if (ptrs.size < 2) pinch = null; return; }
    const d = st.drag;
    st.drag = null;
    $('#scLoupe').classList.add('hidden');
    if (d?.moved && d.target) { render(); return; }
    if (d && !d.moved && ev.type === 'pointerup') {
      const now = Date.now();
      if (lastTap && now - lastTap.t < 320 && dist(lastTap.screen, d.start.screen) < 30) {
        lastTap = null;
        if (st.view.z > 1.05) resetZoom();
        else { zoomAt(d.start.screen[0], d.start.screen[1], 3); draw(); }
        return;
      }
      lastTap = { t: now, screen: d.start.screen };
    }
    draw();
  };
  c.addEventListener('pointerup', end);
  c.addEventListener('pointercancel', end);
}

/* ---------- enlaces ---------- */

let bound = false;
function bindOnce() {
  if (bound) return;
  bound = true;
  bindGestures();
  $('#scBack').addEventListener('click', () => {
    if (st.step === 'result' && !st.busy) { st.step = 'crop'; resultSeq++; busy(null); render(); return; }
    const opts = st.opts;
    close();
    opts?.onClose?.();
  });
  $('#scAuto').addEventListener('click', () => {
    if (!st.auto) return;
    st.quad = st.auto.map((p) => [...p]);
    st.touched = false;
    render();
  });
  $('#scFull').addEventListener('click', () => {
    st.quad = insetQuad(0);
    st.touched = true;
    render();
  });
  $('#scZoom').addEventListener('click', resetZoom);
  $('#scNext').addEventListener('click', showResult);
  $('#scFilters').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-f]');
    if (!b || st.busy || b.dataset.f === st.filter) return;
    st.filter = b.dataset.f;
    st.opts.onFilter?.(st.filter);
    renderFilters();
    const t = st.thumbs.get(st.filter);
    // Mientras llega la versión grande se muestra la miniatura (respuesta instantánea).
    if (t) { st.result = t; draw(); }
    refreshResult({ thumbs: false });
  });
  $('#scTools').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-a]');
    if (!b || st.busy) return;
    if (b.dataset.a === 'rotL' || b.dataset.a === 'rotR') {
      st.rot = (st.rot + (b.dataset.a === 'rotR' ? 1 : 3)) % 4;
      st.thumbs.clear();
      renderFilters();
      refreshResult();
    } else if (b.dataset.a === 'crop') {
      st.step = 'crop';
      resultSeq++;
      busy(null);
      render();
    }
  });
  $('#scDone').addEventListener('click', finish);
  $$('.sc-retake').forEach((b) => b.addEventListener('click', () => {
    if (st.busy) return;
    const opts = st.opts;
    close();
    (opts.onRetake || opts.onClose)?.();
  }));
  window.addEventListener('resize', () => { if (st.img) { st.view = null; draw(); } });
}
