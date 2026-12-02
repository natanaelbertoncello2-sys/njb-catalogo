// Worker del escáner: busca la hoja (en vivo y en la foto) y la endereza/limpia fuera del hilo principal.
// Usa el mismo OpenCV.js que las panorámicas y las medidas (se descarga una vez y queda en caché).
/* global importScripts, ScanCore */
const CV_URL = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';
const DETECT_SIDE = 1000; // la foto se busca a esta resolución; el ajuste fino deja las esquinas en su lugar

// Devuelve {cv} y no cv directo: el módulo de OpenCV tiene un .then propio (ver pano-worker.js).
let ready = null;
function loadCV() {
  if (!ready) {
    ready = (async () => {
      importScripts(CV_URL, 'scan-core.js');
      let cv = self.cv;
      if (cv instanceof Promise) cv = (await cv.then((m) => ({ m }))).m;
      else if (!cv.Mat) await new Promise((r) => { cv.onRuntimeInitialized = r; });
      return { cv };
    })();
    ready.catch(() => { ready = null; });
  }
  return ready;
}

const errText = (err) => (typeof err === 'number' ? 'Error interno de OpenCV' : err?.message || String(err));

// La foto que se está escaneando (resolución completa), para no mandarla de nuevo en cada filtro.
let src = null;
let srcKey = null;

function toImageData(mat) {
  const img = new ImageData(new Uint8ClampedArray(mat.data), mat.cols, mat.rows);
  return img;
}

self.onmessage = async (ev) => {
  const { id, op, warm } = ev.data;
  if (warm) { loadCV().catch(() => {}); return; }
  try {
    const { cv } = await loadCV().catch(() => { throw new Error('No se pudo descargar el motor del escáner (¿sin conexión?)'); });

    if (op === 'detect') {
      // Cuadro chico de la cámara en vivo.
      const mat = cv.matFromImageData(ev.data.image);
      try { self.postMessage({ id, result: ScanCore.detect(cv, mat, { live: true }) }); } finally { mat.delete(); }
      return;
    }

    if (op === 'load') {
      src?.delete();
      src = cv.matFromImageData(ev.data.image);
      srcKey = ev.data.key;
      const k = Math.min(1, DETECT_SIDE / Math.max(src.cols, src.rows));
      const small = new cv.Mat();
      cv.resize(src, small, new cv.Size(Math.round(src.cols * k), Math.round(src.rows * k)), 0, 0, cv.INTER_AREA);
      let found = null;
      try { found = ScanCore.detect(cv, small, { live: false }); } finally { small.delete(); }
      self.postMessage({ id, result: { quad: found ? found.quad.map(([x, y]) => [x / k, y / k]) : null } });
      return;
    }

    if (op === 'render') {
      if (!src || srcKey !== ev.data.key) throw new Error('La foto ya no está cargada');
      const out = ScanCore.render(cv, src, ev.data.quad, ev.data);
      try {
        const image = toImageData(out);
        self.postMessage({ id, result: { image } }, [image.data.buffer]);
      } finally { out.delete(); }
      return;
    }

    if (op === 'free') {
      if (!ev.data.key || ev.data.key === srcKey) { src?.delete(); src = null; srcKey = null; }
      self.postMessage({ id, result: true });
      return;
    }
    throw new Error('Operación desconocida: ' + op);
  } catch (err) {
    self.postMessage({ id, error: errText(err) });
  }
};
