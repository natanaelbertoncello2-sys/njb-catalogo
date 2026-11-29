// Empresa para la que trabaja la cámara. Sistema RED la abre con ?empresa=<slug> cuando no es DUO DICO;
// queda guardada para cuando se abre sin parámetro (p. ej. desde el ícono). Sin nada = DUO DICO, que
// funciona exactamente igual que siempre (mismas carpetas, mismos ajustes guardados).
export const EMPRESA_BASE = 'duodico';
const KEY = 'njb-empresa';
const SLUG = /^[a-z0-9_]{1,60}$/;

function leer() {
  const pedida = new URLSearchParams(location.search).get('empresa');
  if (pedida && SLUG.test(pedida)) {
    try { localStorage.setItem(KEY, pedida); } catch { /* modo privado */ }
    return pedida;
  }
  let guardada = null;
  try { guardada = localStorage.getItem(KEY); } catch { /* modo privado */ }
  return guardada && SLUG.test(guardada) ? guardada : EMPRESA_BASE;
}

export const EMPRESA = leer();
export const esEmpresaBase = EMPRESA === EMPRESA_BASE;

// Clave de almacenamiento propia de la empresa (ajustes, carpeta elegida). DUO DICO conserva las de siempre.
export const porEmpresa = (clave) => (esEmpresaBase ? clave : `${clave}:${EMPRESA}`);

// Ficha pública de la empresa (nombre y logo) en Firestore. Se guarda para mostrarla sin conexión.
const FICHA_URL = `https://firestore.googleapis.com/v1/projects/duodico-red/databases/(default)/documents/empresas/${EMPRESA}/config_empresa/actual`;
const FICHA_KEY = porEmpresa('njb-empresa-ficha');

export function fichaGuardada() {
  try { return JSON.parse(localStorage.getItem(FICHA_KEY) || 'null'); } catch { return null; }
}

export async function cargarFicha() {
  const res = await fetch(FICHA_URL);
  if (!res.ok) throw new Error(`Ficha de empresa ${res.status}`);
  const f = (await res.json()).fields || {};
  const ficha = { nombre: f.nombre?.stringValue || '', logo: f.logo_base64?.stringValue || '' };
  try { localStorage.setItem(FICHA_KEY, JSON.stringify(ficha)); } catch { /* logo demasiado grande: se pide cada vez */ }
  return ficha;
}
