// Escáner de documentos: encuentra la hoja en la foto (facturas, tickets, cheques, remitos),
// la endereza como si se hubiera escaneado y la limpia (papel blanco parejo, texto nítido).
// Script clásico: lo usa el worker (importScripts) y también se puede probar con Node (require).

/* global self, module */
(function (root) {
  /* ---------------- geometría (sin OpenCV) ---------------- */

  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  // Homografía 3x3 (h33 = 1) que lleva los 4 puntos src a dst. Puntos: [x, y].
  function homography(src, dst) {
    const a = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = src[i], [u, v] = dst[i];
      a.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -v * x, -v * y, v]);
    }
    for (let c = 0; c < 8; c++) {
      let p = c;
      for (let r = c + 1; r < 8; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
      [a[c], a[p]] = [a[p], a[c]];
      const d = a[c][c];
      if (Math.abs(d) < 1e-12) throw new Error('Esquinas inválidas');
      for (let k = c; k < 9; k++) a[c][k] /= d;
      for (let r = 0; r < 8; r++) {
        if (r === c || !a[r][c]) continue;
        const f = a[r][c];
        for (let k = c; k < 9; k++) a[r][k] -= f * a[c][k];
      }
    }
    return [...a.map((r) => r[8]), 1];
  }

  // Ordena 4 esquinas: arriba-izq, arriba-der, abajo-der, abajo-izq.
  function orderQuad(pts) {
    const cx = pts.reduce((s, p) => s + p[0], 0) / 4, cy = pts.reduce((s, p) => s + p[1], 0) / 4;
    const s = [...pts].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    let start = 0;
    for (let i = 1; i < 4; i++) if (s[i][0] + s[i][1] < s[start][0] + s[start][1]) start = i;
    return [0, 1, 2, 3].map((i) => s[(start + i) % 4]);
  }

  function convexHull(pts) {
    if (pts.length < 3) return pts.slice();
    const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], up = [];
    for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
    for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
    return lo.slice(0, -1).concat(up.slice(0, -1));
  }

  function polyArea(p) {
    let s = 0;
    for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; s += a[0] * b[1] - b[0] * a[1]; }
    return Math.abs(s) / 2;
  }
  const polyPerimeter = (p) => p.reduce((s, a, i) => s + dist(a, p[(i + 1) % p.length]), 0);

  // Convexo, sin cruces y con ángulos razonables (una hoja en perspectiva no baja de ~35°).
  function isValidQuad(q, minAngle = 35) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const p = q[i], a = q[(i + 3) % 4], b = q[(i + 1) % 4];
      const cross = (p[0] - a[0]) * (b[1] - p[1]) - (p[1] - a[1]) * (b[0] - p[0]);
      if (Math.abs(cross) < 1e-9) return false;
      if (sign && Math.sign(cross) !== sign) return false;
      sign = Math.sign(cross);
      const v1 = [a[0] - p[0], a[1] - p[1]], v2 = [b[0] - p[0], b[1] - p[1]];
      const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2));
      const ang = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
      if (ang < minAngle || ang > 180 - minAngle) return false;
    }
    return true;
  }

  // Tamaño de la hoja enderezada: el lado más largo de cada par opuesto (no se pierde resolución).
  function outputSize(q, maxSide) {
    let w = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
    let h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
    const k = Math.min(1, maxSide / Math.max(w, h));
    w = Math.max(16, Math.round(w * k));
    h = Math.max(16, Math.round(h * k));
    return { w, h };
  }

  /* ---------------- detección (OpenCV.js) ---------------- */

  const kernel = (cv, shape, k) => cv.getStructuringElement(shape, new cv.Size(k, k));

  function contoursOf(cv, mask, mode) {
    const cs = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(mask, cs, hier, mode, cv.CHAIN_APPROX_SIMPLE);
    const out = [];
    for (let i = 0; i < cs.size(); i++) {
      const c = cs.get(i);
      const d = c.data32S, pts = [];
      for (let k = 0; k < d.length; k += 2) pts.push([d[k], d[k + 1]]);
      c.delete();
      out.push(pts);
    }
    cs.delete(); hier.delete();
    return out;
  }

  // Cuadriláteros posibles para un contorno. Si el polígono tiene 4 lados, ese. Si tiene 5 a 8 (una
  // sombra, un dedo o un doblez le «muerden» una esquina) se prueban combinaciones de 4 de sus lados
  // largos, prolongados hasta cruzarse: así se recupera la esquina tapada. El puntaje elige después.
  function candidateQuads(cv, hull, w, h) {
    if (hull.length < 4) return [];
    const peri = polyPerimeter(hull);
    const curve = cv.matFromArray(hull.length, 1, cv.CV_32SC2, hull.flatMap(([x, y]) => [Math.round(x), Math.round(y)]));
    const approx = new cv.Mat();
    const out = [];
    const seen = new Set();
    const add = (q) => {
      const key = q.map((p) => p.map((v) => Math.round(v / 4)).join(',')).join(';');
      if (!seen.has(key)) { seen.add(key); out.push(q); }
    };
    const inside = (p) => p[0] > -0.03 * w && p[1] > -0.03 * h && p[0] < 1.03 * w && p[1] < 1.03 * h;
    try {
      for (let eps = 0.01; eps <= 0.0601; eps += 0.01) {
        cv.approxPolyDP(curve, approx, eps * peri, true);
        const n = approx.rows;
        const d = approx.data32S;
        const poly = [];
        for (let i = 0; i < n; i++) poly.push([d[2 * i], d[2 * i + 1]]);
        if (n === 4) { add(orderQuad(poly)); break; }
        if (n < 4) break;
        if (n > 8) continue;
        const sides = [];
        for (let i = 0; i < n; i++) {
          const a = poly[i], b = poly[(i + 1) % n], len = dist(a, b);
          if (len >= peri * 0.06) sides.push({ p: a, u: [(b[0] - a[0]) / len, (b[1] - a[1]) / len] });
        }
        if (sides.length < 4) continue;
        const m = sides.length;
        for (let a = 0; a < m; a++) for (let b = a + 1; b < m; b++) for (let c = b + 1; c < m; c++) for (let e = c + 1; e < m; e++) {
          const ls = [sides[a], sides[b], sides[c], sides[e]];
          const q = [];
          for (let i = 0; i < 4; i++) {
            const p = intersect(ls[i], ls[(i + 1) % 4]);
            if (!p || !inside(p)) break;
            q.push(p);
          }
          if (q.length === 4) add(orderQuad(q));
        }
      }
      return out;
    } finally { curve.delete(); approx.delete(); }
  }

  // Bordes de Canny por canal: un cheque celeste sobre una mesa gris puede tener el mismo gris.
  function colorEdges(cv, rgb, t1, t2) {
    const ch = new cv.MatVector();
    cv.split(rgb, ch);
    const acc = new cv.Mat(), e = new cv.Mat();
    for (let i = 0; i < 3; i++) {
      const c = ch.get(i);
      cv.Canny(c, i ? e : acc, t1, t2);
      if (i) cv.bitwise_or(acc, e, acc);
      c.delete();
    }
    e.delete(); ch.delete();
    return acc;
  }

  // Qué parte de cada lado del cuadrilátero cae sobre un borde real de la foto. Descarta
  // cuadriláteros inventados (un lado sobre el borde de la foto, sombras, diagonales).
  function edgeSupport(edges, q, w) {
    const d = edges.data;
    const per = [];
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4];
      const n = Math.max(8, Math.round(dist(a, b) / 2));
      let hit = 0, tot = 0;
      for (let k = 1; k < n; k++) {
        const t = k / n;
        const x = Math.round(a[0] + (b[0] - a[0]) * t), y = Math.round(a[1] + (b[1] - a[1]) * t);
        if (x < 1 || y < 1 || x >= w - 1 || y >= edges.rows - 1) { tot++; continue; }
        tot++;
        if (d[y * w + x]) hit++;
      }
      per.push(tot ? hit / tot : 0);
    }
    return per;
  }

  // Brillo medio dentro y fuera del cuadrilátero (una hoja suele ser más clara que la mesa).
  function brightness(gray, q) {
    const w = gray.cols, h = gray.rows, d = gray.data;
    const H = homography([[0, 0], [1, 0], [1, 1], [0, 1]], q);
    const at = (u, v) => {
      const z = H[6] * u + H[7] * v + H[8];
      const x = Math.round((H[0] * u + H[1] * v + H[2]) / z), y = Math.round((H[3] * u + H[4] * v + H[5]) / z);
      return x >= 0 && y >= 0 && x < w && y < h ? d[y * w + x] : -1;
    };
    let inS = 0, inN = 0, outS = 0, outN = 0;
    for (let i = 1; i < 8; i++) for (let j = 1; j < 8; j++) { const v = at(i / 8, j / 8); if (v >= 0) { inS += v; inN++; } }
    // Anillo justo afuera de la hoja.
    for (let i = 0; i <= 8; i++) {
      for (const [u, v] of [[i / 8, -0.06], [i / 8, 1.06], [-0.06, i / 8], [1.06, i / 8]]) {
        const p = at(u, v); if (p >= 0) { outS += p; outN++; }
      }
    }
    return { inside: inN ? inS / inN : 0, outside: outN ? outS / outN : null };
  }

  // Busca la hoja. rgba: cv.Mat RGBA a baja resolución (300-1000 px). Devuelve
  // { quad, score } en coordenadas de esa imagen, o null.
  function detect(cv, rgba, { live = false } = {}) {
    const w = rgba.cols, h = rgba.rows, imgArea = w * h;
    const minArea = imgArea * (live ? 0.1 : 0.06);
    const rgb = new cv.Mat(), gray = new cv.Mat(), clean = new cv.Mat(), cleanRGB = new cv.Mat();
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    // Cerrar con un núcleo grande borra el texto (oscuro y fino) y deja solo la forma de la hoja.
    const k = Math.max(5, Math.round(Math.max(w, h) / 90) | 1);
    const kc = kernel(cv, cv.MORPH_RECT, k);
    cv.morphologyEx(rgb, cleanRGB, cv.MORPH_CLOSE, kc);
    cv.GaussianBlur(cleanRGB, cleanRGB, new cv.Size(5, 5), 0);
    cv.cvtColor(cleanRGB, gray, cv.COLOR_RGB2GRAY);
    cv.cvtColor(rgba, clean, cv.COLOR_RGBA2GRAY);

    // Mapa de bordes para validar lados: bordes de color + gris, engrosados un poco.
    const e1 = colorEdges(cv, cleanRGB, 20, 60);
    const e2 = new cv.Mat();
    cv.Canny(gray, e2, 15, 45);
    cv.bitwise_or(e1, e2, e1);
    const support = new cv.Mat();
    cv.dilate(e1, support, kernel(cv, cv.MORPH_RECT, 5));

    const cands = [];
    const consider = (mask, mode) => {
      for (const c of contoursOf(cv, mask, mode)) {
        if (c.length < 4) continue;
        const hull = convexHull(c);
        const area = polyArea(hull);
        if (area < minArea || area > imgArea * 0.995) continue;
        for (const q of candidateQuads(cv, hull, w, h)) {
          if (!isValidQuad(q)) continue;
          const qa = polyArea(q);
          // El cuadrilátero tiene que cubrir el contorno (no un pedazo) sin inventar mucho de más.
          if (qa < minArea || area / qa < 0.8 || qa / area > 1.5) continue;
          const sides = edgeSupport(support, q, w);
          const minS = Math.min(...sides), mean = sides.reduce((s, v) => s + v, 0) / 4;
          if (minS < 0.4 || mean < 0.6) continue;
          const br = brightness(gray, q);
          // Más grande, mejor apoyada en bordes reales y más clara que lo que la rodea = más probable.
          const contrast = br.outside == null ? 0.5 : Math.max(0, Math.min(1, (br.inside - br.outside) / 60));
          const score = (qa / imgArea) * mean * mean * (0.6 + 0.4 * contrast) * (br.inside > 90 ? 1 : 0.6);
          cands.push({ quad: q, score });
        }
      }
    };

    // 1) Contornos de bordes (sirve con cualquier fondo).
    const dil = new cv.Mat();
    cv.dilate(e1, dil, kernel(cv, cv.MORPH_RECT, 3));
    consider(dil, cv.RETR_LIST);
    // 2) Hoja clara sobre fondo más oscuro (Otsu).
    const bin = new cv.Mat();
    cv.threshold(gray, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(bin, bin, cv.MORPH_OPEN, kernel(cv, cv.MORPH_RECT, 5));
    consider(bin, cv.RETR_EXTERNAL);

    let best = null;
    for (const c of cands) if (!best || c.score > best.score) best = c;
    if (best) best.quad = refine(clean, best.quad);
    [rgb, gray, clean, cleanRGB, kc, e1, e2, support, dil, bin].forEach((m) => m.delete());
    return best;
  }

  // Ajuste fino: cada lado se acerca al borde más marcado que tenga cerca (perpendicular al lado),
  // se recalcula como recta por mínimos cuadrados y las esquinas salen de cruzar esas rectas.
  function refine(gray, q) {
    const w = gray.cols, h = gray.rows, d = gray.data;
    const R = Math.max(3, Math.round(Math.hypot(w, h) * 0.012));
    const px = (x, y) => {
      const xi = Math.max(0, Math.min(w - 1, Math.round(x))), yi = Math.max(0, Math.min(h - 1, Math.round(y)));
      return d[yi * w + xi];
    };
    const lines = [];
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4];
      const len = dist(a, b);
      const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
      const nx = -uy, ny = ux;
      const pts = [];
      const N = 24;
      for (let k = 2; k < N - 1; k++) {
        const t = k / N;
        const cx = a[0] + (b[0] - a[0]) * t, cy = a[1] + (b[1] - a[1]) * t;
        let bestG = 0, bestO = 0;
        for (let o = -R; o <= R; o++) {
          // Diferencia entre ambos lados (promediando a lo largo del lado: el texto no engaña).
          let g = 0;
          for (let s = -2; s <= 2; s++) {
            const bx = cx + ux * s * 2, by = cy + uy * s * 2;
            g += px(bx + nx * (o + 1.5), by + ny * (o + 1.5)) - px(bx + nx * (o - 1.5), by + ny * (o - 1.5));
          }
          g = Math.abs(g);
          if (g > bestG) { bestG = g; bestO = o; }
        }
        if (bestG > 5 * 25) pts.push([cx + nx * bestO, cy + ny * bestO]);
      }
      if (pts.length < 6) return q;
      lines.push(fitLine(pts));
    }
    const out = [];
    for (let i = 0; i < 4; i++) {
      const p = intersect(lines[(i + 3) % 4], lines[i]);
      if (!p || dist(p, q[i]) > R * 2.5) return q;
      out.push(p);
    }
    return isValidQuad(out) ? out : q;
  }

  // Recta por mínimos cuadrados totales, descartando los puntos más alejados (texto, sombras).
  function fitLine(pts) {
    let use = pts;
    let line = null;
    for (let iter = 0; iter < 2; iter++) {
      const mx = use.reduce((s, p) => s + p[0], 0) / use.length, my = use.reduce((s, p) => s + p[1], 0) / use.length;
      let sxx = 0, syy = 0, sxy = 0;
      for (const [x, y] of use) { sxx += (x - mx) ** 2; syy += (y - my) ** 2; sxy += (x - mx) * (y - my); }
      const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      line = { p: [mx, my], u: [Math.cos(ang), Math.sin(ang)] };
      const res = pts.map(([x, y]) => Math.abs((x - mx) * -line.u[1] + (y - my) * line.u[0]));
      const sorted = [...res].sort((a, b) => a - b);
      const cut = Math.max(1.5, sorted[Math.floor(sorted.length * 0.6)] * 2);
      const next = pts.filter((_, i) => res[i] <= cut);
      if (next.length < 5) break;
      use = next;
    }
    return line;
  }

  function intersect(l1, l2) {
    const [x1, y1] = l1.p, [dx1, dy1] = l1.u, [x2, y2] = l2.p, [dx2, dy2] = l2.u;
    const den = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(den) < 1e-6) return null;
    const t = ((x2 - x1) * dy2 - (y2 - y1) * dx2) / den;
    return [x1 + dx1 * t, y1 + dy1 * t];
  }

  /* ---------------- enderezar y limpiar ---------------- */

  // Fondo del papel (la luz de la foto) estimado sin el texto: se achica y se «cierra» (borra lo oscuro y
  // fino sin correr los bordes de las sombras); la mediana saca lo que quede sin borronear esos bordes.
  function paperLight(cv, gray) {
    const W = gray.cols, H = gray.rows;
    const s = Math.min(1, 600 / Math.max(W, H));
    const small = new cv.Mat(), bg = new cv.Mat();
    cv.resize(gray, small, new cv.Size(Math.max(8, Math.round(W * s)), Math.max(8, Math.round(H * s))), 0, 0, cv.INTER_AREA);
    const k = kernel(cv, cv.MORPH_RECT, 9);
    cv.morphologyEx(small, small, cv.MORPH_CLOSE, k);
    cv.medianBlur(small, small, 15);
    cv.GaussianBlur(small, small, new cv.Size(3, 3), 0);
    cv.resize(small, bg, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);
    // Sin ceros: dividir por casi nada saturaría.
    const floor = new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(16));
    cv.max(bg, floor, bg);
    floor.delete();
    small.delete(); k.delete();
    return bg;
  }

  // Niveles: lo que queda bajo «negro» va a 0 y lo que pasa «blanco» a 255.
  function levels(cv, m, black, white) {
    const a = 255 / (white - black);
    cv.convertScaleAbs(m, m, a, -black * a);
  }

  // src: cv.Mat RGBA (la foto entera). quad: esquinas en coords de src.
  // filter: 'original' | 'color' (mejorado) | 'gray' | 'bw'. rot: 0..3 (giros de 90° horario).
  // Devuelve un cv.Mat RGBA nuevo (el llamador lo libera).
  function render(cv, src, quad, { filter = 'color', rot = 0, maxSide = 3508 } = {}) {
    const q = orderQuad(quad);
    const { w, h } = outputSize(q, maxSide);
    // Se recorta un hilo del borde (m px): así no queda ni una línea de la mesa alrededor.
    const m = Math.round(Math.max(w, h) * 0.004);
    const H = homography(q, [[-m, -m], [w + m, -m], [w + m, h + m], [-m, h + m]]);
    const M = cv.matFromArray(3, 3, cv.CV_64F, H);
    const warped = new cv.Mat();
    cv.warpPerspective(src, warped, M, new cv.Size(w, h), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
    M.delete();

    let out = warped;
    if (filter !== 'original') {
      const gray = new cv.Mat();
      cv.cvtColor(warped, gray, cv.COLOR_RGBA2GRAY);
      const bg = paperLight(cv, gray);
      if (filter === 'color') {
        const ch = new cv.MatVector();
        cv.split(warped, ch);
        const parts = new cv.MatVector();
        for (let i = 0; i < 3; i++) {
          const c = ch.get(i), o = new cv.Mat();
          cv.divide(c, bg, o, 255);
          levels(cv, o, 35, 238);
          parts.push_back(o);
          c.delete(); o.delete();
        }
        const a = ch.get(3); parts.push_back(a); a.delete();
        out = new cv.Mat();
        cv.merge(parts, out);
        ch.delete(); parts.delete();
      } else {
        const g = new cv.Mat();
        cv.divide(gray, bg, g, 255);
        if (filter === 'gray') levels(cv, g, 40, 235);
        else {
          // Blanco y negro: con la luz ya pareja alcanza un umbral global (las letras grandes no
          // quedan huecas como con el umbral adaptativo). Otsu, acotado por si la hoja está casi vacía.
          const tmp = new cv.Mat();
          let t = cv.threshold(g, tmp, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
          t = Math.max(150, Math.min(205, t || 180));
          cv.threshold(g, g, t, 255, cv.THRESH_BINARY);
          tmp.delete();
        }
        out = new cv.Mat();
        cv.cvtColor(g, out, cv.COLOR_GRAY2RGBA);
        g.delete();
      }
      gray.delete(); bg.delete();
      warped.delete();
    }
    const r = ((rot % 4) + 4) % 4;
    if (r) {
      const turned = new cv.Mat();
      cv.rotate(out, turned, [0, cv.ROTATE_90_CLOCKWISE, cv.ROTATE_180, cv.ROTATE_90_COUNTERCLOCKWISE][r]);
      out.delete();
      out = turned;
    }
    return out;
  }

  const api = { detect, render, orderQuad, isValidQuad, outputSize, homography };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ScanCore = api;
})(typeof self !== 'undefined' ? self : this);
