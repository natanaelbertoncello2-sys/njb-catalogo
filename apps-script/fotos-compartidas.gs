/**
 * NJBCAM - Receptor de fotos para Google Drive
 *
 * INSTALACIÓN:
 * 1. Entrá a https://script.google.com con la cuenta dueña de la carpeta y creá un proyecto nuevo.
 * 2. Pegá todo este código en Code.gs y guardá.
 * 3. Implementar > Nueva implementación > Tipo: "Aplicación web".
 *      - Ejecutar como: "Yo"
 *      - Quién tiene acceso: "Cualquier usuario"
 * 4. Autorizá los permisos que pide Google.
 * 5. Copiá la URL que termina en /exec y pegala en js/config.js (SHARED_SCRIPT_URL).
 *
 * Si modificás el código, hacé Implementar > Gestionar implementaciones > Editar > Nueva versión
 * para que la URL /exec use el código nuevo.
 */

// Carpeta fija de destino: se ignora cualquier carpeta que mande la app
var FOLDER_ID = '1uvd0F7ORNyGLzkYNPR-mCKy0_T199-7f';

var EMPRESA_BASE = 'duodico';
var RAIZ = ['SISTEMA NUEVO', 'SISTEMAREDV2'];

function doPost(e) {
  var cache = CacheService.getScriptCache();
  var clave = null;
  var reservada = false;
  try {
    var body = JSON.parse(e.postData.contents);
    if (!body.name || !body.data) {
      return _json({ ok: false, error: 'Faltan datos (name, data)' });
    }
    var empresa = body.empresa || EMPRESA_BASE;
    if (!/^[a-z0-9_]{1,60}$/.test(empresa)) {
      return _json({ ok: false, error: 'Empresa inválida' });
    }

    // La app reintenta con el mismo uploadId cuando no le llega la respuesta (se cortó la conexión,
    // quedó en segundo plano). Si esa foto ya está en Drive no se crea otra: se devuelve la misma.
    if (body.uploadId) {
      clave = 'subida:' + body.uploadId;
      var previa = _reservar(cache, clave);
      reservada = true;
      if (previa) {
        var existente = _archivo(previa);
        if (existente) {
          if (existente.getName() !== body.name) existente.setName(body.name);
          return _json({ ok: true, id: previa, url: existente.getUrl(), duplicate: true });
        }
      }
    }

    // Facturas de proveedores: van a la carpeta del sistema RED (Mi unidad/SISTEMA NUEVO/SISTEMAREDV2/
    // FACTURAS_PROVEEDORES/POR_CARGAR), que cada PC tiene sincronizada con Drive para escritorio.
    // Pagos de clientes (cheques, transferencias): van a la carpeta de caja
    // (CAJA_CUENTAS/FOTOS_PAGOS/POR_VINCULAR); caja los lee de ahí y los vincula al cliente.
    //
    // Otra empresa (body.empresa distinto de 'duodico'): el mismo árbol, pero bajo
    // SISTEMAREDV2/EMPRESAS/<empresa>/ (sus fotos de productos van a .../EMPRESAS/<empresa>/FOTOS).
    // DUO DICO no manda empresa y sigue yendo exactamente a las carpetas de siempre.
    var sub = body.destino === 'FACTURAS_PROVEEDORES'
      ? ['FACTURAS_PROVEEDORES', 'POR_CARGAR']
      : body.destino === 'FOTOS_PAGOS'
        ? ['CAJA_CUENTAS', 'FOTOS_PAGOS', 'POR_VINCULAR']
        : null;
    var folder = empresa !== EMPRESA_BASE
      ? _carpeta(RAIZ.concat(['EMPRESAS', empresa], sub || ['FOTOS']))
      : sub
        ? _carpeta(RAIZ.concat(sub))
        : DriveApp.getFolderById(FOLDER_ID);
    var bytes = Utilities.base64Decode(body.data);
    var blob = Utilities.newBlob(bytes, body.mimeType || 'image/jpeg', body.name);
    var file = folder.createFile(blob);
    if (clave) cache.put(clave, file.getId(), 21600);

    return _json({ ok: true, id: file.getId(), url: file.getUrl() });
  } catch (err) {
    if (reservada) cache.remove(clave);
    return _json({ ok: false, error: String(err) });
  }
}

// Permite probar la URL desde el navegador
// ?check=<uploadId> le dice a la app si esa foto ya quedó guardada
function doGet(e) {
  if (e && e.parameter && e.parameter.check) {
    var v = CacheService.getScriptCache().get('subida:' + e.parameter.check);
    return _json({ ok: true, exists: !!v && v !== 'pendiente' });
  }
  return _json({ ok: true, message: 'NJBCAM Drive activo', facturas: true, pagos: true, empresas: true });
}

// Busca (o crea) la carpeta siguiendo los nombres desde «Mi unidad».
// La cámara sube varias hojas a la vez: sin el candado cada una creaba su propia carpeta
// (Drive permite dos con el mismo nombre). Se recuerda el ID para no volver a buscarla.
function _carpeta(nombres) {
  var props = PropertiesService.getScriptProperties();
  var clave = 'carpeta:' + nombres.join('/');
  var guardada = _porId(props.getProperty(clave));
  if (guardada) return guardada;
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    guardada = _porId(props.getProperty(clave)); // otra subida la pudo crear mientras esperaba
    if (guardada) return guardada;
    var f = DriveApp.getRootFolder();
    for (var i = 0; i < nombres.length; i++) {
      var it = f.getFoldersByName(nombres[i]);
      f = it.hasNext() ? it.next() : f.createFolder(nombres[i]);
    }
    props.setProperty(clave, f.getId());
    return f;
  } finally {
    lock.releaseLock();
  }
}

function _porId(id) {
  if (!id) return null;
  try {
    var f = DriveApp.getFolderById(id);
    return f.isTrashed() ? null : f;
  } catch (e) {
    return null;
  }
}

// Reserva el id de subida. Devuelve el ID del archivo si esa foto ya se subió (reintento de la app),
// o null si es la primera vez. Si otra subida de la misma foto está en curso, espera a que termine.
function _reservar(cache, clave) {
  for (var i = 0; i < 40; i++) {
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    var v;
    try {
      v = cache.get(clave);
      if (!v) {
        cache.put(clave, 'pendiente', 120);
        return null;
      }
    } finally {
      lock.releaseLock();
    }
    if (v !== 'pendiente') return v;
    Utilities.sleep(1500);
  }
  throw new Error('La subida anterior de esta foto sigue en curso');
}

function _archivo(id) {
  try {
    var f = DriveApp.getFileById(id);
    return f.isTrashed() ? null : f;
  } catch (e) {
    return null;
  }
}

function _json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
