const express = require('express');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });
const { getAuthorizedClient, getGoogle } = require('./drive');

function getGestorRole(req) {
  const cookies = req.headers.cookie || '';
  const found = cookies.split(';').map(c => c.trim()).find(c => c.startsWith('gestor_role='));
  return found ? decodeURIComponent(found.split('=')[1]) : 'admin';
}

function authorizeGasto(req, gasto) {
  if (!gasto) return false;
  const role = getGestorRole(req);
  if (role === 'admin') return true;
  
  const rawSuc = gasto.sucursal || (gasto.categoria === 'TOYOTA PONIENTE' ? 'Toyota Farrera Poniente' : 'Toyota Chiapas');
  const isPoniente = rawSuc.includes('Poniente');
  
  if (role === 'poniente') return isPoniente;
  if (role === 'oriente') return !isPoniente;
  return false;
}

let _db = null;
const os = require('os');

function getDataDir() {
  if (process.env.VERCEL) {
    const tmpData = path.join(os.tmpdir(), 'gestor_data');
    if (!fs.existsSync(tmpData)) fs.mkdirSync(tmpData, { recursive: true });
    const tmpDb = path.join(tmpData, 'gastos.db');
    const bundledDb = path.join(__dirname, '..', 'data', 'gastos.db');
    if (!fs.existsSync(tmpDb) && fs.existsSync(bundledDb)) {
      try { fs.copyFileSync(bundledDb, tmpDb); } catch (e) {}
    }
    return tmpData;
  }
  const localData = path.join(__dirname, '..', 'data');
  if (!fs.existsSync(localData)) fs.mkdirSync(localData, { recursive: true });
  return localData;
}

function getDB() {
  if (_db) return _db;
  
  const Database = require('better-sqlite3');
  const DATA_DIR = getDataDir();
  
  _db = new Database(path.join(DATA_DIR, 'gastos.db'));
  _db.pragma('journal_mode = WAL');

  _db.exec(`
    CREATE TABLE IF NOT EXISTS gastos (
      id TEXT PRIMARY KEY,
      uuid TEXT,
      proveedor TEXT NOT NULL,
      folio TEXT,
      fecha_factura TEXT,
      monto REAL,
      concepto TEXT,
      fecha_solicitud TEXT,
      estatus TEXT DEFAULT 'en_proceso',
      categoria TEXT,
      mes TEXT,
      sheet_url TEXT,
      comprobante_pago_url TEXT,
      sucursal TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )
  `);

  // Migraciones
  try { _db.exec(`ALTER TABLE gastos ADD COLUMN sheet_url TEXT`); } catch (err) {}
  try { _db.exec(`ALTER TABLE gastos ADD COLUMN comprobante_pago_url TEXT`); } catch (err) {}
  try { _db.exec(`ALTER TABLE gastos ADD COLUMN sucursal TEXT`); } catch (err) {}
  try { _db.exec(`ALTER TABLE gastos ADD COLUMN factura_url TEXT`); } catch (err) {}
  try { _db.exec(`ALTER TABLE gastos ADD COLUMN updated_at TEXT`); } catch (err) {}

  // Tablas para Bandeja de Entrada (Gmail) y Configuración Persistente
  _db.exec(`
    CREATE TABLE IF NOT EXISTS bandeja_estado (
      id_clave TEXT PRIMARY KEY,
      message_id TEXT,
      uuid TEXT,
      estatus TEXT DEFAULT 'pendiente',
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE TABLE IF NOT EXISTS bandeja_cache (
      message_id TEXT PRIMARY KEY,
      fecha_ms INTEGER,
      data_json TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE TABLE IF NOT EXISTS bandeja_config (
      clave TEXT PRIMARY KEY,
      valor TEXT,
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    );
  `);

  return _db;
}

// ── Categories ────────────────────────────────────────────
const CATEGORIAS = [
  'NORMATIVAS',
  'MANTENIMIENTO DE PLANTA',
  'RECOLECCIÓN DE BASURA, DESASOLVE Y RP',
  'PROGRAMAS AVANZADOS TOYOTA',
  'ASESORÍAS (AMBIENTAL, ADACH, ETC)',
  'GESTORÍAS (CFE, PROGRAMA INTERNO, PAGO A GOBIERNO)',
  'PAGO ANUAL TOTEM',
  'ADECUACIONES A SOLICITADO POR VRI',
  'MANTENIMIENTOS Y REPARACIÓN EN GENERAL',
  'ACTIVO FIJO',
  'GPS UNIDAD MOVIL Y UTILITARIA',
  'FUMIGACIÓN',
  'FORO KAIZEN',
  'TOYOTA PONIENTE',
  'GASTO MENSUAL VIDEO WALL',
  'SISTEMA DE MONITOREO ANTIROBO',
  'VISITAS COMERCIALES',
  'OTROS'
];

// ── GET /api/gastos/categorias ────────────────────────────
router.get('/categorias', (req, res) => {
  res.json({ ok: true, categorias: CATEGORIAS });
});

// ── GET /api/gastos/proveedores ───────────────────────────
router.get('/proveedores', async (req, res) => {
  try {
    await ensureFreshDatabaseFromDrive(false);
    const db = getDB();
    const rows = db.prepare("SELECT DISTINCT proveedor FROM gastos WHERE id != '00000000-0000-0000-0000-000000000000' ORDER BY proveedor ASC").all();
    res.json({ ok: true, proveedores: rows.map(r => r.proveedor) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── GET /api/gastos/check/:uuid ───────────────────────────
router.get('/check/:uuid', async (req, res) => {
  try {
    await ensureFreshDatabaseFromDrive(false);
    const db = getDB();
    const row = db.prepare('SELECT id FROM gastos WHERE uuid = ?').get(req.params.uuid);
    res.json({ ok: true, exists: !!row });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── GET /api/gastos  →  List expenses ──
router.get('/', async (req, res) => {
  const { mes, anio, categoria, estatus, desde, hasta, proveedor, sucursal } = req.query;

  try {
    await ensureFreshDatabaseFromDrive(false);
    const db = getDB();
    let sql = "SELECT * FROM gastos WHERE id != '00000000-0000-0000-0000-000000000000'";
    const params = [];
    
    if (mes && anio) {
      sql += ' AND mes = ?';
      params.push(`${anio}-${mes}`);
    } else if (anio) {
      sql += ' AND mes LIKE ?';
      params.push(`${anio}-%`);
    } else if (mes) {
      sql += ' AND mes LIKE ?';
      params.push(`%-${mes}`);
    }
    
    if (estatus) { sql += ' AND estatus = ?'; params.push(estatus); }
    if (desde) { sql += ' AND fecha_factura >= ?'; params.push(desde); }
    if (hasta) { sql += ' AND fecha_factura <= ?'; params.push(hasta); }
    if (proveedor) { sql += ' AND proveedor LIKE ?'; params.push(`%${proveedor}%`); }
    
    if (categoria) {
      const catArray = categoria.split('|').filter(Boolean);
      if (catArray.length > 0) {
        sql += ` AND categoria IN (${catArray.map(() => '?').join(',')})`;
        params.push(...catArray);
      }
    }
    
    sql += ' ORDER BY created_at DESC';
    const rows = db.prepare(sql).all(...params);

    // Filtrado por sucursal según el rol de usuario
    const role = getGestorRole(req);
    let targetSucursal = sucursal;
    if (role === 'poniente') {
      targetSucursal = 'Toyota Farrera Poniente';
    } else if (role === 'oriente') {
      targetSucursal = 'Toyota Chiapas';
    }

    let finalRows = rows;
    if (targetSucursal) {
      finalRows = rows.filter(r => {
        const rSuc = r.sucursal || (r.categoria === 'TOYOTA PONIENTE' ? 'Toyota Farrera Poniente' : 'Toyota Chiapas');
        return rSuc === targetSucursal;
      });
    }

    const total = finalRows.reduce((sum, r) => sum + (r.monto || 0), 0);
    const enProceso = finalRows.filter(r => r.estatus === 'en_proceso').length;
    const pagados = finalRows.filter(r => r.estatus === 'pagado').length;
    
    res.json({ ok: true, gastos: finalRows, resumen: { total, enProceso, pagados, count: finalRows.length } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── GET /api/gastos/meses ────────────────────────────
router.get('/meses', (req, res) => {
  try {
    const db = getDB();
    const rows = db.prepare("SELECT DISTINCT mes FROM gastos WHERE id != '00000000-0000-0000-0000-000000000000' ORDER BY mes DESC").all();
    res.json({ ok: true, meses: rows.map(r => r.mes) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── POST /api/gastos  →  Create expense ────────────────────
router.post('/', async (req, res) => {
  const { uuid, proveedor, folio, fechaFactura, monto, concepto, fechaSolicitud, estatus, categoria, sheet_url, factura_url, facturaUrl, sucursal, isAutoXml } = req.body;
  if (!proveedor || !folio) return res.status(400).json({ ok: false, error: 'Proveedor y folio son requeridos.' });

  const role = getGestorRole(req);
  let finalSucursal = sucursal;
  if (role === 'poniente') {
    finalSucursal = 'Toyota Farrera Poniente';
  } else if (role === 'oriente') {
    finalSucursal = 'Toyota Chiapas';
  }

  const finalFacturaUrl = factura_url || facturaUrl || '';
  const mes = fechaFactura ? fechaFactura.substring(0, 7) : new Date().toISOString().substring(0, 7);

  try {
    const row = await withFreshGastosWrite((db, ctx) => {
      if (uuid && uuid.trim() !== '') {
        const existing = db.prepare('SELECT * FROM gastos WHERE UPPER(TRIM(uuid)) = UPPER(TRIM(?))').get(uuid.trim());
        if (existing) {
          ctx.touchedId = existing.id;
          // Proteger concepto y categoría editados por el usuario cuando llega un auto-registro de Paso 3 (XML crudo)
          const hasExistingConcepto = existing.concepto && String(existing.concepto).trim() !== '';
          const nextConcepto = (isAutoXml && hasExistingConcepto)
            ? existing.concepto
            : ((concepto && String(concepto).trim() !== '') ? String(concepto).trim() : existing.concepto);

          const hasCustomCat = existing.categoria && existing.categoria !== 'OTROS';
          const nextCategoria = (isAutoXml && hasCustomCat)
            ? existing.categoria
            : ((categoria && String(categoria).trim() !== '') ? String(categoria).trim() : existing.categoria);

          db.prepare(`
            UPDATE gastos SET
              proveedor = ?, folio = ?, fecha_factura = ?, monto = ?,
              concepto = ?,
              categoria = ?,
              sheet_url = CASE WHEN ? != '' THEN ? ELSE sheet_url END,
              factura_url = CASE WHEN ? != '' THEN ? ELSE factura_url END,
              sucursal = CASE WHEN ? != '' THEN ? ELSE sucursal END,
              updated_at = datetime('now','localtime')
            WHERE id = ?
          `).run(
            proveedor, folio, fechaFactura || existing.fecha_factura, monto !== undefined ? monto : existing.monto,
            nextConcepto || '',
            nextCategoria || 'OTROS',
            sheet_url || '', sheet_url || '',
            finalFacturaUrl || '', finalFacturaUrl || '',
            finalSucursal || '', finalSucursal || '',
            existing.id
          );
          return db.prepare('SELECT * FROM gastos WHERE id = ?').get(existing.id);
        }
      }

      const id = uuidv4();
      ctx.touchedId = id;
      db.prepare(`
        INSERT INTO gastos (id, uuid, proveedor, folio, fecha_factura, monto, concepto, fecha_solicitud, estatus, categoria, mes, sheet_url, factura_url, sucursal, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))
      `).run(
        id, uuid || '', proveedor, folio || '', fechaFactura || '', monto || 0,
        concepto || '', fechaSolicitud || '', estatus || 'en_proceso', categoria || 'OTROS',
        mes, sheet_url || '', finalFacturaUrl || '', finalSucursal || ''
      );
      return db.prepare('SELECT * FROM gastos WHERE id = ?').get(id);
    });

    res.json({ ok: true, gasto: row });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── PUT /api/gastos/:id  →  Update expense ──────────────────
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const { proveedor, folio, fechaFactura, monto, concepto, fechaSolicitud, estatus, categoria, sheet_url, factura_url, facturaUrl, sucursal } = req.body;

  try {
    const out = await withFreshGastosWrite((db, ctx) => {
      const existing = db.prepare('SELECT * FROM gastos WHERE id = ?').get(id);
      if (!existing) return { status: 404, error: 'Gasto no encontrado.' };

      if (!authorizeGasto(req, existing)) {
        return { status: 403, error: 'No tienes permisos para modificar este gasto.' };
      }

      const role = getGestorRole(req);
      let finalSucursal = sucursal;
      if (role === 'poniente') {
        finalSucursal = 'Toyota Farrera Poniente';
      } else if (role === 'oriente') {
        finalSucursal = 'Toyota Chiapas';
      }

      const finalFacturaUrl = factura_url !== undefined ? factura_url : (facturaUrl !== undefined ? facturaUrl : existing.factura_url);
      const mes = fechaFactura ? fechaFactura.substring(0, 7) : existing.mes;

      ctx.touchedId = id;
      db.prepare(`
        UPDATE gastos SET
          proveedor = ?, folio = ?, fecha_factura = ?, monto = ?,
          concepto = ?, fecha_solicitud = ?, estatus = ?, categoria = ?, mes = ?, sheet_url = ?, factura_url = ?, sucursal = ?,
          updated_at = datetime('now','localtime')
        WHERE id = ?
      `).run(
        proveedor || existing.proveedor, folio || existing.folio, fechaFactura || existing.fecha_factura,
        monto !== undefined ? monto : existing.monto, concepto !== undefined ? concepto : existing.concepto,
        fechaSolicitud || existing.fecha_solicitud, estatus || existing.estatus,
        categoria || existing.categoria, mes, 
        sheet_url !== undefined ? sheet_url : existing.sheet_url,
        finalFacturaUrl !== undefined ? finalFacturaUrl : existing.factura_url,
        finalSucursal !== undefined ? finalSucursal : existing.sucursal,
        id
      );

      return { status: 200, gasto: db.prepare('SELECT * FROM gastos WHERE id = ?').get(id) };
    });

    if (out.status !== 200) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, gasto: out.gasto });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── PATCH /api/gastos/:id/estatus ────────────────
router.patch('/:id/estatus', async (req, res) => {
  const { id } = req.params;
  const { estatus } = req.body;

  try {
    const out = await withFreshGastosWrite((db, ctx) => {
      const existing = db.prepare('SELECT * FROM gastos WHERE id = ?').get(id);
      if (!existing) return { status: 404, error: 'Gasto no encontrado.' };

      if (!authorizeGasto(req, existing)) {
        return { status: 403, error: 'No tienes permisos para modificar este gasto.' };
      }

      ctx.touchedId = id;
      db.prepare("UPDATE gastos SET estatus = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(estatus, id);
      return { status: 200, gasto: db.prepare('SELECT * FROM gastos WHERE id = ?').get(id) };
    });

    if (out.status !== 200) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, gasto: out.gasto });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── DELETE /api/gastos/:id ────────────────
router.delete('/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const out = await withFreshGastosWrite((db, ctx) => {
      const existing = db.prepare('SELECT * FROM gastos WHERE id = ?').get(id);
      if (!existing) return { status: 404, error: 'Gasto no encontrado.' };

      if (!authorizeGasto(req, existing)) {
        return { status: 403, error: 'No tienes permisos para eliminar este gasto.' };
      }

      ctx.allowDeleteId = id;
      db.prepare('DELETE FROM gastos WHERE id = ?').run(id);
      return { status: 200 };
    });

    if (out.status !== 200) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, mensaje: 'Gasto eliminado.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── GET /api/gastos/stats  →  Data for Charts ──────────────
router.get('/stats', async (req, res) => {
  const { desde, hasta, categoria, mes: mesFiltro, anio: anioFiltro, rango, sucursal } = req.query;

  try {
    await ensureFreshDatabaseFromDrive(false);
    const db = getDB();
    const proveedor = req.query.proveedor || '';
    let dateFilter = "WHERE id != '00000000-0000-0000-0000-000000000000'";

    if (desde) dateFilter += ` AND fecha_factura >= '${desde}'`;
    if (hasta) dateFilter += ` AND fecha_factura <= '${hasta}'`;
    if (proveedor) dateFilter += ` AND proveedor LIKE '%${proveedor.replace(/'/g, "''")}%'`;

    if (categoria) {
      const catArray = categoria.split('|').filter(Boolean);
      if (catArray.length > 0) {
        dateFilter += ` AND categoria IN (${catArray.map(c => `'${c.replace(/'/g, "''")}'`).join(',')})`;
      }
    }

    if (mesFiltro && anioFiltro) {
      dateFilter += ` AND mes = '${anioFiltro}-${mesFiltro}'`;
    } else if (anioFiltro) {
      dateFilter += ` AND mes LIKE '${anioFiltro}-%'`;
    } else if (mesFiltro) {
      dateFilter += ` AND mes LIKE '%-${mesFiltro}'`;
    }

    const now = new Date();
    if (rango === 'mes') {
      dateFilter += ` AND mes = '${now.toISOString().substring(0, 7)}'`;
    } else if (rango === 'trimestre') {
      now.setMonth(now.getMonth() - 2);
      dateFilter += ` AND mes >= '${now.toISOString().substring(0, 7)}'`;
    } else if (rango === 'anual') {
      dateFilter += ` AND SUBSTR(mes, 1, 4) = '${now.getFullYear()}'`;
    }

    const rows = db.prepare(`SELECT monto, categoria, mes, fecha_factura, sucursal FROM gastos ${dateFilter}`).all();

    // Filtrado por sucursal según el rol de usuario
    const role = getGestorRole(req);
    let targetSucursal = sucursal;
    if (role === 'poniente') {
      targetSucursal = 'Toyota Farrera Poniente';
    } else if (role === 'oriente') {
      targetSucursal = 'Toyota Chiapas';
    }

    let finalRows = rows;
    if (targetSucursal) {
      finalRows = rows.filter(r => {
        const rSuc = r.sucursal || (r.categoria === 'TOYOTA PONIENTE' ? 'Toyota Farrera Poniente' : 'Toyota Chiapas');
        return rSuc === targetSucursal;
      });
    }

    // Agregar datos en memoria
    const monthlyObj = {};
    const byCategoryObj = {};
    
    finalRows.forEach(r => {
      const label = (mesFiltro || desde || hasta || rango === 'mes') ? r.fecha_factura : r.mes;
      monthlyObj[label] = (monthlyObj[label] || 0) + (r.monto || 0);
      byCategoryObj[r.categoria] = (byCategoryObj[r.categoria] || 0) + (r.monto || 0);
    });

    const monthly = Object.entries(monthlyObj).map(([label, total]) => ({ label, total })).sort((a,b) => a.label.localeCompare(b.label));
    const byCategory = Object.entries(byCategoryObj).map(([categoria, total]) => ({ categoria, total })).sort((a,b) => b.total - a.total);

    res.json({ ok: true, stats: { monthly, byCategory, yearly: [] } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── POST /api/gastos/:id/upload-pago ────────────────
router.post('/:id/upload-pago', upload.single('file'), async (req, res) => {
  const { id } = req.params;
  const file = req.file;
  if (!file) return res.status(400).json({ ok: false, error: 'No se recibió archivo.' });

  try {
    await ensureFreshDatabaseFromDrive(true);
    const db0 = getDB();
    const gasto = db0.prepare('SELECT * FROM gastos WHERE id = ?').get(id);
    if (!gasto) return res.status(404).json({ ok: false, error: 'Gasto no encontrado.' });

    if (!authorizeGasto(req, gasto)) {
      return res.status(403).json({ ok: false, error: 'No tienes permisos para modificar este gasto.' });
    }

    const client = getAuthorizedClient();
    if (!client) return res.status(401).json({ ok: false, error: 'Google no autorizado.' });
    const drive = getGoogle().drive({ version: 'v3', auth: client });

    // Step 1: Find or create the provider subfolder
    const rootFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
    const safeProv = String(gasto.proveedor || 'PROVEEDOR').replace(/'/g, "\\'");
    const searchRes = await drive.files.list({
      q: `'${rootFolderId}' in parents and name='${safeProv}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
      fields: 'files(id)'
    });
    
    let folderId;
    if (searchRes.data.files.length > 0) {
      folderId = searchRes.data.files[0].id;
    } else {
      const newFolder = await drive.files.create({
        requestBody: { name: gasto.proveedor, mimeType: 'application/vnd.google-apps.folder', parents: [rootFolderId] },
        fields: 'id'
      });
      folderId = newFolder.data.id;
    }

    // Step 2: Upload the PDF
    const driveRes = await drive.files.create({
      requestBody: { name: `PAGO_${gasto.folio}_${file.originalname}`, parents: [folderId] },
      media: { mimeType: 'application/pdf', body: require('stream').Readable.from(file.buffer) },
      fields: 'id, webViewLink'
    });

    const url = driveRes.data.webViewLink;

    // Step 3: Update DB safely with fresh pull + merge-safe backup
    await withFreshGastosWrite((db, ctx) => {
      ctx.touchedId = id;
      db.prepare("UPDATE gastos SET comprobante_pago_url = ?, estatus = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(url, 'pagado', id);
    });

    res.json({ ok: true, url });
  } catch (err) {
    console.error('Upload pago error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── DELETE /api/gastos/:id/pago ────────────────
router.delete('/:id/pago', async (req, res) => {
  const { id } = req.params;
  try {
    const out = await withFreshGastosWrite((db, ctx) => {
      const gasto = db.prepare('SELECT * FROM gastos WHERE id = ?').get(id);
      if (!gasto) return { status: 404, error: 'Gasto no encontrado.' };

      if (!authorizeGasto(req, gasto)) {
        return { status: 403, error: 'No tienes permisos para modificar este gasto.' };
      }

      ctx.touchedId = id;
      ctx.allowClearPago = true;
      db.prepare("UPDATE gastos SET comprobante_pago_url = NULL, estatus = ?, updated_at = datetime('now','localtime') WHERE id = ?").run('en_proceso', id);
      return { status: 200 };
    });

    if (out.status !== 200) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, mensaje: 'Comprobante eliminado del registro.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── POST /api/gastos/:id/upload-factura ──────────────
router.post('/:id/upload-factura', upload.single('file'), async (req, res) => {
  const { id } = req.params;
  const file = req.file;
  if (!file) return res.status(400).json({ ok: false, error: 'No se recibió archivo.' });

  try {
    await ensureFreshDatabaseFromDrive(true);
    const db0 = getDB();
    const gasto = db0.prepare('SELECT * FROM gastos WHERE id = ?').get(id);
    if (!gasto) return res.status(404).json({ ok: false, error: 'Gasto no encontrado.' });

    if (!authorizeGasto(req, gasto)) {
      return res.status(403).json({ ok: false, error: 'No tienes permisos para modificar este gasto.' });
    }

    const client = getAuthorizedClient();
    if (!client) return res.status(401).json({ ok: false, error: 'Google no autorizado.' });
    const drive = getGoogle().drive({ version: 'v3', auth: client });

    // Buscar o crear carpeta del proveedor
    const rootFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
    const safeProv = String(gasto.proveedor || 'PROVEEDOR').replace(/'/g, "\\'");
    const searchRes = await drive.files.list({
      q: `'${rootFolderId}' in parents and name='${safeProv}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
      fields: 'files(id)'
    });
    
    let folderId;
    if (searchRes.data.files.length > 0) {
      folderId = searchRes.data.files[0].id;
    } else {
      const newFolder = await drive.files.create({
        requestBody: { name: gasto.proveedor, mimeType: 'application/vnd.google-apps.folder', parents: [rootFolderId] },
        fields: 'id'
      });
      folderId = newFolder.data.id;
    }

    // Subir PDF de la factura
    const driveRes = await drive.files.create({
      requestBody: { name: `FACTURA_${gasto.folio || 'S-F'}_${file.originalname}`, parents: [folderId] },
      media: { mimeType: 'application/pdf', body: require('stream').Readable.from(file.buffer) },
      fields: 'id, webViewLink'
    });

    const url = driveRes.data.webViewLink;

    // Actualizar BD de forma atómica
    await withFreshGastosWrite((db, ctx) => {
      ctx.touchedId = id;
      db.prepare("UPDATE gastos SET factura_url = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(url, id);
    });

    res.json({ ok: true, url });
  } catch (err) {
    console.error('Upload factura error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── DELETE /api/gastos/:id/factura ──────────────────
router.delete('/:id/factura', async (req, res) => {
  const { id } = req.params;
  try {
    const out = await withFreshGastosWrite((db, ctx) => {
      const gasto = db.prepare('SELECT * FROM gastos WHERE id = ?').get(id);
      if (!gasto) return { status: 404, error: 'Gasto no encontrado.' };

      if (!authorizeGasto(req, gasto)) {
        return { status: 403, error: 'No tienes permisos para modificar este gasto.' };
      }

      ctx.touchedId = id;
      ctx.allowClearFactura = true;
      db.prepare("UPDATE gastos SET factura_url = NULL, updated_at = datetime('now','localtime') WHERE id = ?").run(id);
      return { status: 200 };
    });

    if (out.status !== 200) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, mensaje: 'Factura eliminada del registro.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Sincronización con Google Drive (Serializada y Merge-Safe) ────
const DRIVE_DB_FILENAME = 'gestor_facturas_database_v2.db';
const ANTIGRAVITY_FOLDER_ID = '1KaGywtG0CnKVKJE5wL8cVSq48U7tvl0F';
let backupTimer = null;
let isBackingUp = false;
let pendingBackup = false;
let activeBackupPromise = null;
let lastDriveModifiedTime = '';
let lastDriveCheckAt = 0;
let writeMutex = Promise.resolve();

function withFreshGastosWrite(mutatorFn) {
  const task = async () => {
    await ensureFreshDatabaseFromDrive(true);
    const db = getDB();
    const ctx = { touchedId: null, allowDeleteId: null, allowClearPago: false, allowClearFactura: false, skipBackup: false };
    const result = await mutatorFn(db, ctx);
    if (!ctx.skipBackup && !(result && result.status && result.status >= 400)) {
      await backupDatabaseToDrive(ctx);
    }
    return result;
  };
  const p = writeMutex.then(task, task);
  writeMutex = p.catch(() => {});
  return p;
}

function triggerBackup() {
  if (process.env.RENDER) return;
  if (backupTimer) clearTimeout(backupTimer);
  backupTimer = setTimeout(() => {
    backupDatabaseToDrive().catch(err => {
      console.error('⚠️ Error en respaldo automático a Drive:', err.message);
    });
  }, 1000);
}

// Fusión segura fila-por-fila antes de subir a Drive para que dos contenedores concurrentes jamás se pisen
async function mergeRemoteDbBeforeUpload(drive, fileId, localDb, opts = {}) {
  const DATA_DIR = getDataDir();
  const remoteTemp = path.join(DATA_DIR, `gastos_merge_${Date.now()}.db.tmp`);
  try {
    const dest = fs.createWriteStream(remoteTemp);
    const driveRes = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'stream' });
    await new Promise((resolve, reject) => {
      driveRes.data.pipe(dest).on('finish', resolve).on('error', reject);
    });
    const stats = fs.statSync(remoteTemp);
    if (!stats || stats.size === 0) return { merged: false, remoteCount: 0 };

    const Database = require('better-sqlite3');
    const remoteDb = new Database(remoteTemp, { readonly: true });
    const remoteRows = remoteDb.prepare("SELECT * FROM gastos").all();
    let remoteBandeja = [];
    try { remoteBandeja = remoteDb.prepare("SELECT * FROM bandeja_estado").all(); } catch (_) {}
    remoteDb.close();

    const localRows = localDb.prepare("SELECT * FROM gastos").all();
    const localById = new Map(localRows.map(r => [r.id, r]));
    const localUuids = new Set(localRows.map(r => String(r.uuid || '').trim().toUpperCase()).filter(Boolean));

    const insertGasto = localDb.prepare(`
      INSERT OR REPLACE INTO gastos
        (id, uuid, proveedor, folio, fecha_factura, monto, concepto, fecha_solicitud, estatus, categoria, mes, sheet_url, comprobante_pago_url, sucursal, factura_url, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = localDb.transaction(() => {
      for (const r of remoteRows) {
        if (r.id === '00000000-0000-0000-0000-000000000000') continue;
        if (opts.allowDeleteId && r.id === opts.allowDeleteId) continue;

        const local = localById.get(r.id);
        const rUuid = String(r.uuid || '').trim().toUpperCase();
        if (!local) {
          // Si otro contenedor insertó un gasto nuevo que este contenedor no tenía, conservarlo!
          if (rUuid && localUuids.has(rUuid)) continue;
          insertGasto.run(
            r.id, r.uuid || '', r.proveedor, r.folio || '', r.fecha_factura || '', r.monto || 0,
            r.concepto || '', r.fecha_solicitud || '', r.estatus || 'en_proceso', r.categoria || 'OTROS',
            r.mes || '', r.sheet_url || '', r.comprobante_pago_url || null, r.sucursal || '', r.factura_url || null,
            r.created_at || new Date().toISOString(), r.updated_at || null
          );
        } else if (opts.touchedId === r.id) {
          // Esta fila fue editada por ESTA petición; solo preservar enlaces remotos si no se borraron explícitamente
          const mergedPagoUrl = opts.allowClearPago ? local.comprobante_pago_url : (local.comprobante_pago_url || r.comprobante_pago_url || null);
          const mergedEstatus = opts.allowClearPago ? local.estatus : ((local.estatus === 'pagado' || (mergedPagoUrl && !opts.allowClearPago)) ? 'pagado' : local.estatus);
          const mergedFacturaUrl = opts.allowClearFactura ? local.factura_url : (local.factura_url || r.factura_url || null);
          const mergedSheetUrl = local.sheet_url || r.sheet_url || '';
          if (mergedPagoUrl !== local.comprobante_pago_url || mergedEstatus !== local.estatus || mergedFacturaUrl !== local.factura_url || mergedSheetUrl !== local.sheet_url) {
            insertGasto.run(
              local.id, local.uuid || '', local.proveedor, local.folio || '', local.fecha_factura || '', local.monto || 0,
              local.concepto || '', local.fecha_solicitud || '', mergedEstatus, local.categoria || 'OTROS',
              local.mes || '', mergedSheetUrl, mergedPagoUrl, local.sucursal || '', mergedFacturaUrl,
              local.created_at || r.created_at || '', local.updated_at || new Date().toISOString()
            );
          }
        } else {
          // Esta fila NO fue modificada por esta petición -> la versión remota en Drive es más reciente; adoptarla!
          insertGasto.run(
            r.id, r.uuid || '', r.proveedor, r.folio || '', r.fecha_factura || '', r.monto || 0,
            r.concepto || '', r.fecha_solicitud || '', r.estatus || 'en_proceso', r.categoria || 'OTROS',
            r.mes || '', r.sheet_url || '', r.comprobante_pago_url || null, r.sucursal || '', r.factura_url || null,
            r.created_at || '', r.updated_at || null
          );
        }
      }

      if (remoteBandeja.length > 0) {
        const insBandeja = localDb.prepare(`
          INSERT OR IGNORE INTO bandeja_estado (id_clave, message_id, uuid, estatus, updated_at)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const b of remoteBandeja) {
          insBandeja.run(b.id_clave, b.message_id || '', b.uuid || '', b.estatus || 'pendiente', b.updated_at || '');
        }
      }
    });
    tx();

    const remoteRealCount = remoteRows.filter(r => r.id !== '00000000-0000-0000-0000-000000000000').length;
    console.log(`🔀 Fusión segura completada con copia remota (${remoteRealCount} registros remotos).`);
    return { merged: true, remoteCount: remoteRealCount };
  } catch (mergeErr) {
    console.warn('⚠️ Aviso durante fusión previa con Drive:', mergeErr.message);
    return { merged: false, remoteCount: 0 };
  } finally {
    if (fs.existsSync(remoteTemp)) {
      try { fs.unlinkSync(remoteTemp); } catch (_) {}
    }
  }
}

async function runSingleBackupToDrive(opts = {}) {
  if (process.env.RENDER) {
    console.warn('🛑 [Protección Render] Respaldo desde Render deshabilitado para evitar sobrescribir la BD oficial.');
    return;
  }

  const DATA_DIR = getDataDir();
  const dbPath = path.join(DATA_DIR, 'gastos.db');
  const backupTempPath = path.join(DATA_DIR, `gastos_backup_${Date.now()}.db`);

  try {
    let client = getAuthorizedClient();
    if (!client) {
      try {
        const { restoreTokensFromDatabase } = require('./drive');
        await restoreTokensFromDatabase();
        client = getAuthorizedClient();
      } catch (e) {}
    }
    if (!client) {
      console.log('ℹ️ Google Drive no autorizado, omitiendo respaldo de base de datos.');
      return;
    }

    if (!fs.existsSync(dbPath)) {
      console.log('ℹ️ Archivo local de base de datos no existe. Omitiendo respaldo.');
      return;
    }

    const db = getDB();
    let countRow = db.prepare("SELECT count(*) as count FROM gastos WHERE id != '00000000-0000-0000-0000-000000000000'").get();
    let count = countRow ? countRow.count : 0;

    if (count === 0) {
      console.warn('⚠️ Alerta de seguridad: La base de datos local tiene 0 registros. Omitiendo respaldo a Drive para proteger la copia remota.');
      return;
    }

    const drive = getGoogle().drive({ version: 'v3', auth: client });
    const searchRes = await drive.files.list({
      q: `name = '${DRIVE_DB_FILENAME}' and trashed = false`,
      fields: 'files(id, modifiedTime)',
      orderBy: 'modifiedTime desc'
    });

    if (searchRes.data.files && searchRes.data.files.length > 0) {
      const fileId = searchRes.data.files[0].id;
      const remoteModTime = searchRes.data.files[0].modifiedTime || '';

      // Si otro contenedor subió una versión más nueva (o si este contenedor nunca había verificado Drive),
      // fusionar fila-por-fila ANTES de subir para evitar CUALQUIER pérdida de datos!
      if (remoteModTime && (!lastDriveModifiedTime || remoteModTime !== lastDriveModifiedTime)) {
        const mergeInfo = await mergeRemoteDbBeforeUpload(drive, fileId, db, opts);
        countRow = db.prepare("SELECT count(*) as count FROM gastos WHERE id != '00000000-0000-0000-0000-000000000000'").get();
        count = countRow ? countRow.count : 0;
        const minAllowed = mergeInfo.remoteCount - (opts.allowDeleteId ? 1 : 0);
        if (mergeInfo.remoteCount > 0 && count < minAllowed) {
          console.error(`🛑 Bloqueado respaldo inseguro: local (${count}) < remoto (${mergeInfo.remoteCount}).`);
          return;
        }
      }

      await db.backup(backupTempPath);
      console.log(`💾 Respaldando base de datos SQLite (${count} registros) en Google Drive (${DRIVE_DB_FILENAME})...`);

      const media = {
        mimeType: 'application/x-sqlite3',
        body: fs.createReadStream(backupTempPath)
      };

      const updRes = await drive.files.update({
        fileId,
        requestBody: { name: DRIVE_DB_FILENAME },
        media,
        fields: 'id, modifiedTime'
      });
      if (updRes?.data?.modifiedTime) {
        lastDriveModifiedTime = updRes.data.modifiedTime;
        lastDriveCheckAt = Date.now();
      }
      console.log('✅ Respaldo de base de datos actualizado con éxito en Google Drive.');
    } else {
      await db.backup(backupTempPath);
      console.log(`💾 Creando respaldo inicial SQLite (${count} registros) en carpeta Antigravity (${DRIVE_DB_FILENAME})...`);
      const media = {
        mimeType: 'application/x-sqlite3',
        body: fs.createReadStream(backupTempPath)
      };
      const createRes = await drive.files.create({
        requestBody: {
          name: DRIVE_DB_FILENAME,
          parents: [ANTIGRAVITY_FOLDER_ID]
        },
        media,
        fields: 'id, modifiedTime'
      });
      if (createRes?.data?.modifiedTime) {
        lastDriveModifiedTime = createRes.data.modifiedTime;
        lastDriveCheckAt = Date.now();
      }
      console.log('✅ Respaldo de base de datos creado con éxito en Google Drive (Antigravity).');
    }

    try {
      const { scheduleMasterSheetSync } = require('../utils/sheets-db');
      scheduleMasterSheetSync(db);
    } catch (e) {}
  } catch (err) {
    console.error('❌ Error al respaldar base de datos en Google Drive:', err.message);
  } finally {
    if (fs.existsSync(backupTempPath)) {
      try { fs.unlinkSync(backupTempPath); } catch (e) {}
    }
  }
}

let pendingBackupOpts = {};
async function backupDatabaseToDrive(opts = {}) {
  if (process.env.RENDER) return;
  if (isBackingUp) {
    pendingBackup = true;
    pendingBackupOpts = { ...pendingBackupOpts, ...opts };
    return activeBackupPromise;
  }
  isBackingUp = true;
  let currentOpts = opts;
  activeBackupPromise = (async () => {
    try {
      do {
        pendingBackup = false;
        const runOpts = currentOpts;
        currentOpts = {};
        await runSingleBackupToDrive(runOpts);
        if (pendingBackup) {
          currentOpts = pendingBackupOpts;
          pendingBackupOpts = {};
        }
      } while (pendingBackup);
    } finally {
      isBackingUp = false;
      activeBackupPromise = null;
    }
  })();
  return activeBackupPromise;
}

async function restoreDatabaseFromDrive() {
  const DATA_DIR = getDataDir();
  const dbPath = path.join(DATA_DIR, 'gastos.db');
  const tempPath = path.join(DATA_DIR, `gastos_download_${Date.now()}.db.tmp`);

  try {
    let client = getAuthorizedClient();
    if (!client) {
      try {
        const { restoreTokensFromDatabase } = require('./drive');
        await restoreTokensFromDatabase();
        client = getAuthorizedClient();
      } catch (e) {}
    }
    if (!client) {
      console.log('ℹ️ Google Drive no autorizado. Usando base de datos SQLite local.');
      return;
    }
    const drive = getGoogle().drive({ version: 'v3', auth: client });

    console.log(`🔍 Buscando respaldo de base de datos (${DRIVE_DB_FILENAME}) en Google Drive...`);
    let res = await drive.files.list({
      q: `name = '${DRIVE_DB_FILENAME}' and trashed = false`,
      fields: 'files(id, modifiedTime)',
      orderBy: 'modifiedTime desc'
    });
    if (!res.data.files || res.data.files.length === 0) {
      res = await drive.files.list({
        q: "name = 'gestor_facturas_database.db' and trashed = false",
        fields: 'files(id, modifiedTime)',
        orderBy: 'modifiedTime desc'
      });
    }

    if (res.data.files && res.data.files.length > 0) {
      const fileId = res.data.files[0].id;
      const remoteModTime = res.data.files[0].modifiedTime || '';
      console.log(`📥 Descargando respaldo seguro desde Google Drive (File ID: ${fileId})...`);

      const dest = fs.createWriteStream(tempPath);
      const driveRes = await drive.files.get(
        { fileId, alt: 'media' },
        { responseType: 'stream' }
      );

      await new Promise((resolve, reject) => {
        driveRes.data
          .pipe(dest)
          .on('finish', resolve)
          .on('error', reject);
      });

      const stats = fs.statSync(tempPath);
      if (!stats || stats.size === 0) {
        console.error('⚠️ El archivo descargado desde Drive está vacío (0 bytes). Restauración abortada.');
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        return;
      }

      const Database = require('better-sqlite3');
      const testDb = new Database(tempPath);
      const testCount = testDb.prepare("SELECT count(*) as count FROM gastos").get().count;
      testDb.close();

      console.log(`✅ Archivo restaurado verificado correctamente con ${testCount} registros.`);

      // Cerrar conexión abierta y limpiar WAL/SHM antes de reemplazar gastos.db
      if (_db) {
        try { _db.close(); } catch (e) {}
        _db = null;
      }
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(dbPath + suffix)) {
          try { fs.unlinkSync(dbPath + suffix); } catch (e) {}
        }
      }

      fs.copyFileSync(tempPath, dbPath);
      try { fs.unlinkSync(tempPath); } catch (e) {}
      lastDriveModifiedTime = remoteModTime;
      lastDriveCheckAt = Date.now();
      console.log('✅ Base de datos SQLite restaurada con éxito.');
    } else {
      console.log('ℹ️ No se encontró ningún respaldo de base de datos en Google Drive.');
    }
  } catch (err) {
    console.error('⚠️ Error al restaurar base de datos desde Google Drive:', err.message);
    if (fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch (e) {}
    }
  }
}

async function ensureFreshDatabaseFromDrive(forceCheck = false) {
  if (!process.env.VERCEL && !forceCheck) return;
  if (isBackingUp) return;
  const now = Date.now();
  if (!forceCheck && lastDriveModifiedTime && (now - lastDriveCheckAt < 2500)) {
    return;
  }
  try {
    let client = getAuthorizedClient();
    if (!client) {
      const { restoreTokensFromDatabase } = require('./drive');
      await restoreTokensFromDatabase();
      client = getAuthorizedClient();
    }
    if (!client) return;
    const drive = getGoogle().drive({ version: 'v3', auth: client });
    const res = await drive.files.list({
      q: `name = '${DRIVE_DB_FILENAME}' and trashed = false`,
      fields: 'files(id, modifiedTime)',
      orderBy: 'modifiedTime desc',
      pageSize: 1
    });
    lastDriveCheckAt = Date.now();
    if (res.data.files && res.data.files.length > 0) {
      const remoteMod = res.data.files[0].modifiedTime || '';
      if (remoteMod && remoteMod !== lastDriveModifiedTime) {
        await restoreDatabaseFromDrive();
      }
    }
  } catch (e) {}
}

// ── GET /api/gastos/:id/download-comprobante ────────
router.get('/:id/download-comprobante', async (req, res) => {
  const { id } = req.params;
  try {
    const db = getDB();
    const row = db.prepare('SELECT comprobante_pago_url FROM gastos WHERE id = ?').get(id);
    if (!row || !row.comprobante_pago_url) return res.status(404).send('No hay comprobante.');
    res.redirect(row.comprobante_pago_url);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// ── GET /api/gastos/:id/download-factura ────────────
router.get('/:id/download-factura', async (req, res) => {
  const { id } = req.params;
  try {
    const db = getDB();
    const row = db.prepare('SELECT * FROM gastos WHERE id = ?').get(id);
    if (!row) return res.status(404).send('Gasto no encontrado.');

    if (row.factura_url && row.factura_url.trim() !== '') {
      return res.redirect(row.factura_url);
    }

    // Búsqueda dinámica en Google Drive si aún no está enlazado directamente
    const client = getAuthorizedClient();
    if (client) {
      const drive = getGoogle().drive({ version: 'v3', auth: client });
      let query = "trashed = false and mimeType = 'application/pdf'";
      if (row.uuid && row.uuid.trim() !== '') {
        query += ` and name contains '${row.uuid.trim()}'`;
      } else if (row.folio && row.folio !== '—' && row.folio.trim() !== '') {
        query += ` and name contains '${row.folio.trim()}'`;
      }

      const searchRes = await drive.files.list({
        q: query,
        fields: 'files(id, name, webViewLink)',
        pageSize: 10
      });

      if (searchRes.data.files && searchRes.data.files.length > 0) {
        // Excluir archivos que sean comprobantes de pago
        const match = searchRes.data.files.find(f => !f.name.toUpperCase().startsWith('PAGO_')) || searchRes.data.files[0];
        if (match && match.webViewLink) {
          await withFreshGastosWrite((freshDb, ctx) => {
            ctx.touchedId = id;
            freshDb.prepare("UPDATE gastos SET factura_url = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(match.webViewLink, id);
          });
          return res.redirect(match.webViewLink);
        }
      }
    }

    return res.status(404).send('No se encontró archivo de factura.');
  } catch (err) {
    res.status(500).send(err.message);
  }
});

module.exports = {
  router,
  getDB,
  getGestorRole,
  withFreshGastosWrite,
  restoreDatabaseFromDrive,
  backupDatabaseToDrive,
  ensureFreshDatabaseFromDrive,
  triggerDriveBackup: triggerBackup
};
