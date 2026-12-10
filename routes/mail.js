const express = require('express');
const { execSync } = require('child_process');
const zlib = require('zlib');
const path = require('path');
const xml2js = require('xml2js');
const router = express.Router();
const { getAuthorizedClient, getGoogle } = require('./drive');
const { getDB, getGestorRole, withFreshGastosWrite, backupDatabaseToDrive, ensureFreshDatabaseFromDrive } = require('./gastos');

// ── Descompresor ZIP en Memoria (Nativo con zlib + Soporte Recursivo ZIP dentro de ZIP) ──
function extractZipBuffer(zipBuf, depth = 0, parentPath = '') {
  const entries = [];
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22 || depth > 3) return entries;

  try {
    // Buscar End of Central Directory (0x06054b50) desde el final
    let eocdOffset = -1;
    const minOffset = Math.max(0, zipBuf.length - 65557);
    for (let i = zipBuf.length - 22; i >= minOffset; i--) {
      if (zipBuf.readUInt32LE(i) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset === -1) return entries;

    const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
    let cdPos = zipBuf.readUInt32LE(eocdOffset + 16);

    for (let e = 0; e < totalEntries; e++) {
      if (cdPos + 46 > zipBuf.length) break;
      if (zipBuf.readUInt32LE(cdPos) !== 0x02014b50) break;

      const compressionMethod = zipBuf.readUInt16LE(cdPos + 10);
      const compressedSize = zipBuf.readUInt32LE(cdPos + 20);
      const uncompressedSize = zipBuf.readUInt32LE(cdPos + 24);
      const fileNameLen = zipBuf.readUInt16LE(cdPos + 28);
      const extraLen = zipBuf.readUInt16LE(cdPos + 30);
      const commentLen = zipBuf.readUInt16LE(cdPos + 32);
      const localHeaderOffset = zipBuf.readUInt32LE(cdPos + 42);

      const entryPath = zipBuf.subarray(cdPos + 46, cdPos + 46 + fileNameLen).toString('utf8');
      cdPos += 46 + fileNameLen + extraLen + commentLen;

      // Ignorar carpetas y metadatos de macOS/Windows
      if (!entryPath || entryPath.endsWith('/') || entryPath.includes('__MACOSX') || entryPath.endsWith('.DS_Store')) {
        continue;
      }

      const baseName = path.posix.basename(entryPath.replace(/\\/g, '/')).trim();
      if (!baseName || baseName.startsWith('._')) continue;

      if (localHeaderOffset + 30 > zipBuf.length) continue;
      if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

      const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      if (dataStart >= zipBuf.length) continue;

      // Soportar ZIP64 del portal del SAT (donde compressedSize = 0xFFFFFFFF)
      const isZip64OrStream = compressedSize === 0xFFFFFFFF || (dataStart + compressedSize > zipBuf.length);
      const compSlice = isZip64OrStream
        ? zipBuf.subarray(dataStart)
        : zipBuf.subarray(dataStart, dataStart + compressedSize);

      let fileBuffer = null;
      if (compressionMethod === 0 && !isZip64OrStream) {
        fileBuffer = Buffer.from(compSlice);
      } else if (compressionMethod === 8) {
        fileBuffer = zlib.inflateRawSync(compSlice);
      }

      if (fileBuffer) {
        const fullEntryPath = parentPath ? `${parentPath}::>${entryPath}` : entryPath;
        const realSize = (uncompressedSize && uncompressedSize !== 0xFFFFFFFF) ? uncompressedSize : fileBuffer.length;

        // Si dentro del ZIP viene otro ZIP (ej. ZIP del SAT dentro de carpeta comprimida), descomprimirlo recursivamente
        if (/\.zip$/i.test(baseName) && depth < 3) {
          const nestedEntries = extractZipBuffer(fileBuffer, depth + 1, fullEntryPath);
          for (const ne of nestedEntries) {
            entries.push(ne);
          }
          continue;
        }

        let mimeType = 'application/octet-stream';
        if (/\.pdf$/i.test(baseName)) mimeType = 'application/pdf';
        else if (/\.xml$/i.test(baseName)) mimeType = 'application/xml';
        else if (/\.png$/i.test(baseName)) mimeType = 'image/png';
        else if (/\.jpe?g$/i.test(baseName)) mimeType = 'image/jpeg';

        entries.push({
          entryPath: fullEntryPath,
          filename: baseName,
          mimeType,
          size: realSize,
          buffer: fileBuffer
        });
      }
    }
  } catch (err) {
    console.warn('⚠️ Error descomprimiendo ZIP en memoria:', err.message);
  }

  return entries;
}

// ── Helpers para Gmail & CFDI ──────────────────────────────

function isAuthorizedBandejaUser(req) {
  const cookies = req.headers.cookie || '';
  const found = cookies.split(';').map(c => c.trim()).find(c => c.startsWith('gestor_emp='));
  const emp = found ? decodeURIComponent(found.split('=')[1]).trim() : '';
  return emp === '9997';
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return '';
  const h = headers.find(x => (x.name || '').toLowerCase() === name.toLowerCase());
  return h ? (h.value || '') : '';
}

function parseSender(fromHeader) {
  if (!fromHeader) return { name: 'Desconocido', email: '' };
  const match = fromHeader.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/);
  if (match) {
    const name = (match[1] || '').trim() || match[2].trim();
    const email = (match[2] || '').trim();
    return { name, email };
  }
  return { name: fromHeader.trim(), email: fromHeader.trim() };
}

function extractPartsRecursive(payload, list = [], partPath = '0') {
  if (!payload) return list;
  const filename = (payload.filename || '').trim();
  const mimeType = (payload.mimeType || '').toLowerCase();
  const headers = payload.headers || [];
  const contentId = getHeader(headers, 'Content-ID');
  const disposition = getHeader(headers, 'Content-Disposition').toLowerCase();
  const size = payload.body?.size || 0;

  if (filename) {
    // Filtrar logos/iconos de firma de correo (ej. Firma-Chiapas-Yoni Ruiz.png, image001.png, outlook, etc.)
    const isSignatureImage =
      /\.(png|gif|jpg|jpeg)$/i.test(filename) &&
      (
        /^firma/i.test(filename) ||
        (contentId && disposition.includes('inline') && size > 0 && size < 25000 && /^(image\d+|outlook|logo|firma|banner|icon)/i.test(filename))
      );

    if (!isSignatureImage) {
      list.push({
        filename,
        mimeType: payload.mimeType || 'application/octet-stream',
        attachmentId: payload.body?.attachmentId || `INLINE_${partPath}`,
        inlineData: payload.body?.data || null,
        size
      });
    }
  }

  if (Array.isArray(payload.parts)) {
    payload.parts.forEach((sub, idx) => {
      extractPartsRecursive(sub, list, `${partPath}.${idx}`);
    });
  }
  return list;
}

function findInlinePartByPath(payload, targetPath, currentPath = '0') {
  if (!payload) return null;
  if (currentPath === targetPath) return payload;
  if (Array.isArray(payload.parts)) {
    for (let i = 0; i < payload.parts.length; i++) {
      const found = findInlinePartByPath(payload.parts[i], targetPath, `${currentPath}.${i}`);
      if (found) return found;
    }
  }
  return null;
}

async function fetchAttachmentBuffer(gmail, messageId, part) {
  if (part.inlineData) {
    return Buffer.from(part.inlineData, 'base64');
  }
  if (!part.attachmentId || part.attachmentId.startsWith('INLINE_')) {
    return null;
  }
  const attRes = await gmail.users.messages.attachments.get({
    userId: 'me',
    messageId,
    id: part.attachmentId
  });
  if (!attRes?.data?.data) return null;
  return Buffer.from(attRes.data.data, 'base64');
}

function getAttr(obj, ...names) {
  if (!obj) return '';
  const attrs = obj.$ || obj;
  for (const n of names) {
    if (attrs[n] !== undefined && attrs[n] !== null && String(attrs[n]).trim() !== '') {
      return String(attrs[n]).trim();
    }
    const lowerKey = Object.keys(attrs).find(k => k.toLowerCase() === n.toLowerCase());
    if (lowerKey && attrs[lowerKey] !== undefined && String(attrs[lowerKey]).trim() !== '') {
      return String(attrs[lowerKey]).trim();
    }
  }
  return '';
}

async function parseCFDIXmlBuffer(buffer) {
  try {
    const xmlStr = buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
    const parsed = await xml2js.parseStringPromise(xmlStr, {
      explicitArray: false,
      ignoreAttrs: false,
      tagNameProcessors: [xml2js.processors.stripPrefix]
    });

    const comp = parsed?.Comprobante;
    if (!comp) return null;

    const emisor = comp.Emisor;
    const receptor = comp.Receptor;

    // Buscar TimbreFiscalDigital dentro de Complemento
    let tfd = null;
    const complementos = Array.isArray(comp.Complemento) ? comp.Complemento : (comp.Complemento ? [comp.Complemento] : []);
    for (const c of complementos) {
      if (c && c.TimbreFiscalDigital) {
        tfd = Array.isArray(c.TimbreFiscalDigital) ? c.TimbreFiscalDigital[0] : c.TimbreFiscalDigital;
        break;
      }
    }

    const uuid = getAttr(tfd, 'UUID').toUpperCase();
    if (!uuid) return null;

    // Concepto principal
    let concepto = '';
    const conceptosWrap = comp.Conceptos;
    if (conceptosWrap && conceptosWrap.Concepto) {
      const lista = Array.isArray(conceptosWrap.Concepto) ? conceptosWrap.Concepto : [conceptosWrap.Concepto];
      if (lista.length > 0) {
        concepto = getAttr(lista[0], 'Descripcion');
      }
    }

    const serie = getAttr(comp, 'Serie');
    const folioRaw = getAttr(comp, 'Folio');
    const folio = folioRaw || (serie ? `${serie}${folioRaw}` : '') || uuid.slice(0, 8);
    const tipoCode = getAttr(comp, 'TipoDeComprobante').toUpperCase();
    const tipoMap = { I: 'Ingreso', E: 'Egreso', T: 'Traslado', N: 'Nómina', P: 'Pago' };

    let totalVal = parseFloat(getAttr(comp, 'Total') || '0') || 0;
    let subTotalVal = parseFloat(getAttr(comp, 'SubTotal') || '0') || 0;
    let monedaVal = getAttr(comp, 'Moneda') || 'MXN';

    // Si es Complemento de Recepción de Pagos (CFDI tipo P) o trae Moneda='XXX' / Total=0,
    // extraer el importe real desde <pago20:Pagos><pago20:Totales MontoTotalPagos="..."/> o <pago20:Pago Monto="..."/>
    if (tipoCode === 'P' || monedaVal.toUpperCase() === 'XXX' || totalVal === 0) {
      for (const c of complementos) {
        if (!c || !c.Pagos) continue;
        const pagosNode = Array.isArray(c.Pagos) ? c.Pagos[0] : c.Pagos;
        if (!pagosNode) continue;

        const totalesNode = Array.isArray(pagosNode.Totales) ? pagosNode.Totales[0] : pagosNode.Totales;
        const montoTotales = parseFloat(getAttr(totalesNode, 'MontoTotalPagos') || '0') || 0;

        const listaPagos = Array.isArray(pagosNode.Pago)
          ? pagosNode.Pago
          : (pagosNode.Pago ? [pagosNode.Pago] : []);

        let sumaPagos = 0;
        let monedaPago = '';
        for (const pItem of listaPagos) {
          sumaPagos += parseFloat(getAttr(pItem, 'Monto') || '0') || 0;
          if (!monedaPago) {
            monedaPago = getAttr(pItem, 'MonedaP');
          }
        }

        const realPaidAmount = montoTotales > 0 ? montoTotales : sumaPagos;
        if (realPaidAmount > 0) {
          totalVal = realPaidAmount;
          subTotalVal = realPaidAmount;
        }
        if (monedaPago && monedaPago.toUpperCase() !== 'XXX') {
          monedaVal = monedaPago.toUpperCase();
        } else if (monedaVal.toUpperCase() === 'XXX') {
          monedaVal = 'MXN';
        }
      }
    }

    if (monedaVal.toUpperCase() === 'XXX') {
      monedaVal = 'MXN';
    }

    return {
      uuid,
      rfcEmisor: getAttr(emisor, 'Rfc') || '—',
      nombreEmisor: getAttr(emisor, 'Nombre') || '—',
      rfcReceptor: getAttr(receptor, 'Rfc') || '—',
      nombreReceptor: getAttr(receptor, 'Nombre') || '—',
      fecha: getAttr(comp, 'Fecha') || '',
      total: totalVal,
      subTotal: subTotalVal,
      moneda: monedaVal,
      tipoComprobante: tipoCode || 'I',
      tipo: tipoMap[tipoCode] || tipoCode || 'Ingreso',
      folio,
      concepto
    };
  } catch (err) {
    return null;
  }
}

function detectSucursal(cfdi, subject, toHeader, snippet) {
  const combined = `${cfdi?.nombreReceptor || ''} ${cfdi?.rfcReceptor || ''} ${subject || ''} ${toHeader || ''} ${snippet || ''}`.toUpperCase();
  if (combined.includes('PONIENTE')) {
    return 'Toyota Farrera Poniente';
  }
  return 'Toyota Chiapas';
}

function pairXmlsAndPdfs(xmlItems, pdfParts, otherParts) {
  const usedPdfIndices = new Set();
  const facturas = [];

  for (const item of xmlItems) {
    const xmlBase = item.part.filename.replace(/\.xml$/i, '').trim().toLowerCase();
    const folioClean = (item.cfdi?.folio || '').trim().toLowerCase();
    const uuidClean = (item.cfdi?.uuid || '').trim().toLowerCase();

    let matchedIdx = -1;

    // 1. Coincidencia exacta de nombre base (ej. F-4821.xml <-> F-4821.pdf)
    matchedIdx = pdfParts.findIndex((p, idx) => {
      if (usedPdfIndices.has(idx)) return false;
      const pdfBase = p.filename.replace(/\.pdf$/i, '').trim().toLowerCase();
      return pdfBase === xmlBase;
    });

    // 2. Coincidencia por UUID o Folio dentro del nombre del PDF
    if (matchedIdx === -1) {
      matchedIdx = pdfParts.findIndex((p, idx) => {
        if (usedPdfIndices.has(idx)) return false;
        const pdfBase = p.filename.replace(/\.pdf$/i, '').trim().toLowerCase();
        if (uuidClean && uuidClean.length > 8 && pdfBase.includes(uuidClean)) return true;
        if (folioClean && folioClean.length >= 2 && pdfBase.includes(folioClean)) return true;
        if (xmlBase.length >= 4 && (pdfBase.includes(xmlBase) || xmlBase.includes(pdfBase))) return true;
        return false;
      });
    }

    // 3. Si solo hay 1 XML y 1 PDF en el correo, emparejarlos
    if (matchedIdx === -1 && xmlItems.length === 1 && pdfParts.length === 1 && !usedPdfIndices.has(0)) {
      matchedIdx = 0;
    }

    // 4. Si hay PDFs disponibles que no parezcan anexos administrativos, tomar el primero libre
    if (matchedIdx === -1) {
      matchedIdx = pdfParts.findIndex((p, idx) => {
        if (usedPdfIndices.has(idx)) return false;
        return !/(cotizaci|presupuesto|orden|pedido|reporte|evidencia|opinion|constancia|estado.?de.?cuenta|caratula)/i.test(p.filename);
      });
    }

    // 5. Fallback al primer PDF libre
    if (matchedIdx === -1) {
      matchedIdx = pdfParts.findIndex((_, idx) => !usedPdfIndices.has(idx));
    }

    let matchedPdf = null;
    if (matchedIdx !== -1) {
      usedPdfIndices.add(matchedIdx);
      matchedPdf = {
        filename: pdfParts[matchedIdx].filename,
        attachmentId: pdfParts[matchedIdx].attachmentId,
        mimeType: pdfParts[matchedIdx].mimeType || 'application/pdf',
        size: pdfParts[matchedIdx].size
      };
    }

    facturas.push({
      idClave: item.cfdi?.uuid || `${item.messageId}_${item.part.filename}`,
      uuid: item.cfdi?.uuid || '',
      folio: item.cfdi?.folio || item.part.filename.replace(/\.xml$/i, ''),
      rfcEmisor: item.cfdi?.rfcEmisor || '—',
      nombreEmisor: item.cfdi?.nombreEmisor || '—',
      rfcReceptor: item.cfdi?.rfcReceptor || '—',
      nombreReceptor: item.cfdi?.nombreReceptor || '—',
      fechaFactura: item.cfdi?.fecha ? item.cfdi.fecha.slice(0, 10) : '',
      total: item.cfdi?.total || 0,
      moneda: item.cfdi?.moneda || 'MXN',
      tipo: item.cfdi?.tipo || 'Ingreso',
      tipoComprobante: item.cfdi?.tipoComprobante || 'I',
      concepto: item.cfdi?.concepto || '',
      sucursal: item.sucursal || 'Toyota Chiapas',
      xml: {
        filename: item.part.filename,
        attachmentId: item.part.attachmentId,
        mimeType: 'application/xml',
        size: item.part.size
      },
      pdf: matchedPdf
    });
  }

  // Los PDFs que no fueron emparejados con ningún XML pasan a Documentación Adicional
  const adjuntosExtra = [];
  pdfParts.forEach((p, idx) => {
    if (!usedPdfIndices.has(idx)) {
      adjuntosExtra.push({
        filename: p.filename,
        attachmentId: p.attachmentId,
        mimeType: p.mimeType || 'application/pdf',
        size: p.size
      });
    }
  });

  otherParts.forEach(p => {
    adjuntosExtra.push({
      filename: p.filename,
      attachmentId: p.attachmentId,
      mimeType: p.mimeType || 'application/octet-stream',
      size: p.size
    });
  });

  return { facturas, adjuntosExtra };
}

// ── Respaldo Permanente en Supabase para bandeja_estado (Evita pérdida en Vercel /tmp) ──
const SUPABASE_CP_URL = process.env.SUPABASE_URL || 'https://ihwucfdwjnguwjxncwdw.supabase.co';
const SUPABASE_CP_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imlod3VjZmR3am5ndXdqeG5jd2R3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk0NzY4MzQsImV4cCI6MjA5NTA1MjgzNH0.A2ND8DKBDGQ6ymhUDs_x6qZtcStoUDyk_0akG2hVD7Q';
const BANDEJA_CLOUD_FOLIO = '__CONTROL_PAGOS_BANDEJA_ESTADO__';
const BANDEJA_CLOUD_DATE = '2099-12-31';

async function loadCloudBandejaEstado() {
  const defaultMap = {
    '0F779449-945D-54D7-9E28-AA7DFBE7E9FE': 'procesado'
  };
  try {
    const url = `${SUPABASE_CP_URL}/rest/v1/taller_citas?folio=eq.${encodeURIComponent(BANDEJA_CLOUD_FOLIO)}&fecha_cita=eq.${BANDEJA_CLOUD_DATE}&select=id,datos_recepcion`;
    const r = await fetch(url, {
      headers: { apikey: SUPABASE_CP_KEY, Authorization: `Bearer ${SUPABASE_CP_KEY}`, 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(3500)
    });
    if (!r.ok) return { rowId: null, estados: defaultMap, ok: false };
    const rows = await r.json();
    const row = rows?.[0];
    const stored = row?.datos_recepcion?.estados || {};
    return {
      rowId: row?.id || null,
      estados: { ...defaultMap, ...stored },
      ok: true
    };
  } catch {
    return { rowId: null, estados: defaultMap, ok: false };
  }
}

async function saveCloudBandejaEstadoEntry(keysToUpdate = {}, status = 'procesado') {
  try {
    const { rowId, estados, ok } = await loadCloudBandejaEstado();
    if (!ok) return false;
    for (const k of Object.keys(keysToUpdate)) {
      const clean = String(k || '').trim().toUpperCase();
      if (clean) estados[clean] = status;
    }
    const nowIso = new Date().toISOString();
    const payload = {
      updated_at: nowIso,
      datos_recepcion: {
        schema: 'CONTROL_PAGOS_BANDEJA_ESTADO_V1',
        updatedAt: nowIso,
        estados
      }
    };
    if (rowId) {
      const res = await fetch(`${SUPABASE_CP_URL}/rest/v1/taller_citas?id=eq.${rowId}`, {
        method: 'PATCH',
        headers: {
          apikey: SUPABASE_CP_KEY,
          Authorization: `Bearer ${SUPABASE_CP_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3500)
      });
      return res.ok;
    } else {
      const res = await fetch(`${SUPABASE_CP_URL}/rest/v1/taller_citas`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_CP_KEY,
          Authorization: `Bearer ${SUPABASE_CP_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify({
          folio: BANDEJA_CLOUD_FOLIO,
          fecha_cita: BANDEJA_CLOUD_DATE,
          cliente: 'CONTROL_PAGOS_BANDEJA_ESTADO',
          ...payload
        }),
        signal: AbortSignal.timeout(3500)
      });
      return res.ok;
    }
  } catch (e) {
    console.warn('⚠️ Aviso guardando bandeja_estado en Supabase:', e.message);
    return false;
  }
}

// ── GET /api/mail/inbox ───────────────────────────────────
// Lista correos de Gmail con facturas XML adjuntas, agrupados por correo
router.get('/inbox', async (req, res) => {
  try {
    if (!isAuthorizedBandejaUser(req)) {
      return res.status(403).json({ ok: false, error: 'La Bandeja de Entrada es exclusiva para el trabajador 9997.' });
    }
    const client = getAuthorizedClient();
    if (!client) {
      return res.status(401).json({
        ok: false,
        needsAuth: true,
        error: 'Google no está autorizado. Conecta tu cuenta para leer la Bandeja de Entrada.'
      });
    }

    const { mes = 'todos', anio = 'todos', limit = '35' } = req.query;
    const maxResults = Math.min(Math.max(parseInt(limit, 10) || 35, 5), 60);

    // Construir filtro de búsqueda para Gmail (incluyendo XML sueltos y archivos ZIP, excluyendo Google Payments)
    let gmailQuery = 'has:attachment (filename:xml OR filename:zip) -from:payments-noreply@google.com -"Google Payments"';
    if (anio && anio !== 'todos') {
      const y = parseInt(anio, 10);
      if (!isNaN(y)) {
        if (mes && mes !== 'todos') {
          const m = parseInt(mes, 10);
          if (!isNaN(m) && m >= 1 && m <= 12) {
            // Margen de 1 día en la consulta a Gmail por zonas horarias, luego filtramos exacto
            const startDate = new Date(Date.UTC(y, m - 1, 1));
            startDate.setUTCDate(startDate.getUTCDate() - 1);
            const endDate = new Date(Date.UTC(y, m, 2));
            const fmt = d => `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
            gmailQuery += ` after:${fmt(startDate)} before:${fmt(endDate)}`;
          }
        } else {
          gmailQuery += ` after:${y - 1}/12/31 before:${y + 1}/01/02`;
        }
      }
    }

    const gmail = getGoogle().gmail({ version: 'v1', auth: client });
    let listRes;
    try {
      listRes = await gmail.users.messages.list({
        userId: 'me',
        q: gmailQuery,
        maxResults
      });
    } catch (apiErr) {
      const msg = apiErr?.message || '';
      const status = apiErr?.code || apiErr?.response?.status;
      if (
        status === 403 ||
        status === 401 ||
        msg.toLowerCase().includes('insufficient permission') ||
        msg.toLowerCase().includes('scope') ||
        msg.toLowerCase().includes('invalid_grant')
      ) {
        return res.status(403).json({
          ok: false,
          needsGmailScope: true,
          error: 'Se requiere autorizar el permiso de lectura de Gmail por única vez.'
        });
      }
      throw apiErr;
    }

    const messages = listRes?.data?.messages || [];
    await ensureFreshDatabaseFromDrive(false);
    const db = getDB();

    // Preparar consultas de caché y cruces con gastos / bandeja_estado
    const getCacheStmt = db.prepare('SELECT data_json FROM bandeja_cache WHERE message_id = ?');
    const setCacheStmt = db.prepare(`
      INSERT INTO bandeja_cache (message_id, fecha_ms, data_json)
      VALUES (?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET fecha_ms = excluded.fecha_ms, data_json = excluded.data_json
    `);

    const gastosRows = db.prepare("SELECT uuid, id, estatus, sucursal, categoria, folio, sheet_url, factura_url, comprobante_pago_url FROM gastos WHERE uuid IS NOT NULL AND uuid != ''").all();
    const gastosByUuid = new Map();
    for (const g of gastosRows) {
      gastosByUuid.set(String(g.uuid).trim().toUpperCase(), g);
    }

    const estadosRows = db.prepare('SELECT id_clave, uuid, message_id, estatus FROM bandeja_estado').all();
    const estadoByClave = new Map();
    const correosBorrados = new Set();
    for (const e of estadosRows) {
      if (e.id_clave) estadoByClave.set(String(e.id_clave).trim().toUpperCase(), e.estatus);
      if (e.uuid) estadoByClave.set(String(e.uuid).trim().toUpperCase(), e.estatus);
      if (e.estatus === 'borrado' && e.message_id && (!e.uuid || String(e.id_clave).startsWith('MSG_'))) {
        correosBorrados.add(String(e.message_id).trim());
      }
    }

    // Fusionar estado permanente desde Supabase (garantiza que marcados manuales jamás se reviertan)
    const cloudBandeja = await loadCloudBandejaEstado();
    for (const [k, st] of Object.entries(cloudBandeja.estados || {})) {
      const cleanK = String(k || '').trim().toUpperCase();
      if (!cleanK || !st) continue;
      estadoByClave.set(cleanK, st);
      if (st === 'borrado' && cleanK.startsWith('MSG_')) {
        correosBorrados.add(cleanK.slice(4));
      }
    }

    const correos = [];
    let cacheDirty = false;

    // Procesar mensajes en lotes pequeños para máxima velocidad sin saturar Gmail API
    const BATCH_SIZE = 6;
    for (let i = 0; i < messages.length; i += BATCH_SIZE) {
      const slice = messages.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(slice.map(async (m) => {
        try {
          if (correosBorrados.has(m.id)) return null;

          const cached = getCacheStmt.get(m.id);
          if (cached && cached.data_json) {
            const parsedCache = JSON.parse(cached.data_json);
            if (parsedCache && parsedCache.cacheVer === 5) {
              if (parsedCache.noInvoice) return null;
              if (Array.isArray(parsedCache.facturas) && parsedCache.facturas.length > 0) {
                return parsedCache;
              }
            }
          }

          const msgRes = await gmail.users.messages.get({
            userId: 'me',
            id: m.id,
            format: 'full'
          });
          const msgData = msgRes.data;
          const headers = msgData.payload?.headers || [];
          const subject = getHeader(headers, 'Subject') || '(Sin asunto)';
          const fromRaw = getHeader(headers, 'From');
          const toRaw = getHeader(headers, 'To');
          const dateHeader = getHeader(headers, 'Date');
          const internalDateMs = parseInt(msgData.internalDate || '0', 10) || Date.parse(dateHeader) || Date.now();
          const fechaCorreoIso = new Date(internalDateMs).toISOString();
          const sender = parseSender(fromRaw);

          const rawPartsAll = extractPartsRecursive(msgData.payload);
          const seenRawKeys = new Set();
          const rawParts = [];
          for (const rp of rawPartsAll) {
            const rKey = `${(rp.filename || '').toLowerCase()}::${rp.size || 0}`;
            if (!seenRawKeys.has(rKey)) {
              seenRawKeys.add(rKey);
              rawParts.push(rp);
            }
          }

          const allParts = [];
          const seenExtractedKeys = new Set();

          // Si hay archivos .zip adjuntos, descomprimirlos automáticamente en memoria (incluyendo ZIPs anidados)
          for (const p of rawParts) {
            if (/\.zip$/i.test(p.filename)) {
              const zipBuf = await fetchAttachmentBuffer(gmail, m.id, p);
              if (zipBuf) {
                const zipEntries = extractZipBuffer(zipBuf);
                for (const entry of zipEntries) {
                  const eKey = `${(entry.filename || '').toLowerCase()}::${entry.size || 0}`;
                  if (seenExtractedKeys.has(eKey)) continue;
                  seenExtractedKeys.add(eKey);
                  allParts.push({
                    filename: entry.filename,
                    mimeType: entry.mimeType,
                    attachmentId: `ZIP_${p.attachmentId}:::${encodeURIComponent(entry.entryPath)}`,
                    preloadedBuffer: entry.buffer,
                    size: entry.size,
                    fromZip: p.filename
                  });
                }
              }
            } else {
              const eKey = `${(p.filename || '').toLowerCase()}::${p.size || 0}`;
              if (!seenExtractedKeys.has(eKey)) {
                seenExtractedKeys.add(eKey);
                allParts.push(p);
              }
            }
          }

          const xmlParts = allParts.filter(p => /\.xml$/i.test(p.filename));
          const pdfParts = allParts.filter(p => /\.pdf$/i.test(p.filename));
          const otherParts = allParts.filter(p => !/\.xml$/i.test(p.filename) && !/\.pdf$/i.test(p.filename));

          if (xmlParts.length === 0) {
            try {
              setCacheStmt.run(m.id, internalDateMs, JSON.stringify({ cacheVer: 5, messageId: m.id, noInvoice: true, facturas: [] }));
              cacheDirty = true;
            } catch (e) {}
            return null;
          }

          // Descargar y parsear cada XML adjunto (o usar buffer ya descomprimido del ZIP)
          const xmlItems = [];
          for (const xp of xmlParts) {
            const buf = xp.preloadedBuffer || await fetchAttachmentBuffer(gmail, m.id, xp);
            const cfdi = buf ? await parseCFDIXmlBuffer(buf) : null;
            const sucursal = detectSucursal(cfdi, subject, toRaw, msgData.snippet);
            xmlItems.push({
              messageId: m.id,
              part: xp,
              cfdi,
              sucursal
            });
          }

          const { facturas, adjuntosExtra } = pairXmlsAndPdfs(xmlItems, pdfParts, otherParts);
          if (facturas.length === 0) return null;

          const emailItem = {
            cacheVer: 5,
            messageId: m.id,
            threadId: msgData.threadId,
            subject,
            fromName: sender.name,
            fromEmail: sender.email,
            to: toRaw,
            snippet: msgData.snippet || '',
            fechaMs: internalDateMs,
            fechaIso: fechaCorreoIso,
            facturas,
            adjuntosExtra
          };

          try {
            setCacheStmt.run(m.id, internalDateMs, JSON.stringify(emailItem));
            cacheDirty = true;
          } catch (cacheErr) {}

          return emailItem;
        } catch (msgErr) {
          console.warn(`⚠️ Error procesando correo ${m.id}:`, msgErr.message);
          return null;
        }
      }));

      for (const item of batchResults) {
        if (item) correos.push(item);
      }
    }

    const role = getGestorRole(req);

    // Ordenar del más reciente al más antiguo y deduplicar por UUID para no duplicar cuando un correo fue reenviado
    correos.sort((a, b) => b.fechaMs - a.fechaMs);
    const seenUuidsInInbox = new Set();

    // Enriquecer cada factura con su estatus actual (Automático por BD Gastos + Manual)
    const correosEnriquecidos = [];
    for (const c of correos) {
      if (correosBorrados.has(c.messageId)) continue;

      // Excluir correos de Google Payments / Google Cloud México
      const senderCheck = `${c.fromName || ''} ${c.fromEmail || ''} ${c.subject || ''}`.toLowerCase();
      if (senderCheck.includes('google payments') || senderCheck.includes('payments-noreply@google.com')) {
        continue;
      }

      // Filtrado exacto por mes/año del correo si fue solicitado
      if (anio && anio !== 'todos') {
        const d = new Date(c.fechaMs);
        // Ajustar a hora de México (UTC-6) para evitar brincos de día
        const mxDate = new Date(d.getTime() - 6 * 60 * 60 * 1000);
        const itemYear = String(mxDate.getUTCFullYear());
        const itemMonth = String(mxDate.getUTCMonth() + 1).padStart(2, '0');
        if (itemYear !== String(anio)) continue;
        if (mes && mes !== 'todos' && itemMonth !== String(mes).padStart(2, '0')) continue;
      }

      const facturasSinGoogle = (c.facturas || []).filter(f => {
        const emisorStr = `${f.nombreEmisor || ''} ${f.rfcEmisor || ''}`.toUpperCase();
        return !emisorStr.includes('GOOGLE CLOUD') && !emisorStr.includes('GCM221031837');
      });
      if (facturasSinGoogle.length === 0) continue;

      const facturasConEstatus = facturasSinGoogle.map(f => {
        const uuidUpper = (f.uuid || '').toUpperCase();
        const claveUpper = (f.idClave || '').toUpperCase();
        if (uuidUpper) {
          if (seenUuidsInInbox.has(uuidUpper)) return null;
          seenUuidsInInbox.add(uuidUpper);
        }
        const gastoMatch = uuidUpper ? gastosByUuid.get(uuidUpper) : null;
        const manualStatus = estadoByClave.get(uuidUpper) || estadoByClave.get(claveUpper) || null;

        if (manualStatus === 'borrado') return null;

        let estatus = 'pendiente';
        let origenEstatus = 'pendiente';
        let sucursalFinal = f.sucursal || 'Toyota Chiapas';

        if (gastoMatch) {
          estatus = 'procesado';
          origenEstatus = 'gastos_db';
          if (gastoMatch.sucursal) {
            sucursalFinal = gastoMatch.sucursal;
          } else if (gastoMatch.categoria === 'TOYOTA PONIENTE') {
            sucursalFinal = 'Toyota Farrera Poniente';
          }
        } else if (manualStatus) {
          estatus = manualStatus;
          origenEstatus = 'manual';
        }

        return {
          ...f,
          sucursal: sucursalFinal,
          estatus,
          origenEstatus,
          gastoId: gastoMatch ? gastoMatch.id : null,
          estatusPagoGasto: gastoMatch ? gastoMatch.estatus : null
        };
      }).filter(Boolean);

      if (facturasConEstatus.length === 0) continue;

      // Si el usuario tiene rol restringido (oriente / poniente), adaptar o filtrar
      if (role === 'poniente') {
        facturasConEstatus.forEach(f => {
          if (!f.gastoId) f.sucursal = 'Toyota Farrera Poniente';
        });
      } else if (role === 'oriente') {
        facturasConEstatus.forEach(f => {
          if (!f.gastoId) f.sucursal = 'Toyota Chiapas';
        });
      }

      correosEnriquecidos.push({
        ...c,
        facturas: facturasConEstatus
      });
    }

    // Ordenar del más reciente al más antiguo
    correosEnriquecidos.sort((a, b) => b.fechaMs - a.fechaMs);

    // Disparar alertas a Telegram en segundo plano si entraron correos nuevos
    processTelegramNotificationsForCorreos(gmail, correosEnriquecidos).catch(e => {
      console.warn('⚠️ Aviso en notificación Telegram:', e.message);
    });

    return res.json({
      ok: true,
      correos: correosEnriquecidos
    });
  } catch (err) {
    console.error('🔥 Error en GET /api/mail/inbox:', err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Helper para obtener Buffer de cualquier adjunto (suelto, inline o dentro de ZIP) ──
async function resolveAttachmentBuffer(gmail, messageId, attachmentId, filename = '') {
  if (!attachmentId) return null;
  let buffer = null;

  if (attachmentId.startsWith('ZIP_')) {
    const rawZipSpec = attachmentId.slice(4);
    const sepIdx = rawZipSpec.indexOf(':::');
    if (sepIdx !== -1) {
      const zipAttId = rawZipSpec.slice(0, sepIdx);
      const targetEntryPath = decodeURIComponent(rawZipSpec.slice(sepIdx + 3));
      let zipBuf = null;
      if (zipAttId.startsWith('INLINE_')) {
        const partPath = zipAttId.replace(/^INLINE_/, '');
        const msgRes = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' });
        const part = findInlinePartByPath(msgRes.data.payload, partPath);
        if (part && part.body && part.body.data) {
          zipBuf = Buffer.from(part.body.data, 'base64');
        }
      } else {
        const attRes = await gmail.users.messages.attachments.get({
          userId: 'me',
          messageId,
          id: zipAttId
        });
        if (attRes?.data?.data) {
          zipBuf = Buffer.from(attRes.data.data, 'base64');
        }
      }
      if (zipBuf) {
        const entries = extractZipBuffer(zipBuf);
        const foundEntry = entries.find(e => e.entryPath === targetEntryPath || e.filename === filename);
        if (foundEntry) {
          buffer = foundEntry.buffer;
        }
      }
    }
  } else if (attachmentId.startsWith('INLINE_')) {
    const partPath = attachmentId.replace(/^INLINE_/, '');
    const msgRes = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' });
    const part = findInlinePartByPath(msgRes.data.payload, partPath);
    if (part && part.body && part.body.data) {
      buffer = Buffer.from(part.body.data, 'base64');
    }
  } else {
    const attRes = await gmail.users.messages.attachments.get({
      userId: 'me',
      messageId,
      id: attachmentId
    });
    if (attRes?.data?.data) {
      buffer = Buffer.from(attRes.data.data, 'base64');
    }
  }

  return buffer;
}

// ── GET /api/mail/attachment/:messageId/:attachmentId ─────
// Descarga o muestra en línea un archivo adjunto de Gmail (.xml, .pdf, imágenes, cotizaciones)
router.get('/attachment/:messageId/:attachmentId', async (req, res) => {
  try {
    if (!isAuthorizedBandejaUser(req)) {
      return res.status(403).send('Acceso exclusivo para el trabajador 9997.');
    }
    const client = getAuthorizedClient();
    if (!client) return res.status(401).send('Google no autorizado');

    const { messageId, attachmentId } = req.params;
    const { filename = 'archivo', mimeType = 'application/octet-stream', download = '0' } = req.query;
    const gmail = getGoogle().gmail({ version: 'v1', auth: client });

    const buffer = await resolveAttachmentBuffer(gmail, messageId, attachmentId, filename);

    if (!buffer) {
      return res.status(404).send('Archivo adjunto no encontrado en el correo.');
    }

    // Determinar Content-Type limpio
    let contentType = mimeType;
    if (/\.pdf$/i.test(filename)) contentType = 'application/pdf';
    else if (/\.xml$/i.test(filename)) contentType = 'application/xml; charset=utf-8';
    else if (/\.png$/i.test(filename)) contentType = 'image/png';
    else if (/\.jpe?g$/i.test(filename)) contentType = 'image/jpeg';

    const safeFilename = encodeURIComponent(filename).replace(/['()]/g, escape);
    const dispType = download === '1' ? 'attachment' : 'inline';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `${dispType}; filename*=UTF-8''${safeFilename}`);
    res.send(buffer);
  } catch (err) {
    console.error('🔥 Error descargando adjunto de Gmail:', err.message);
    res.status(500).send('Error al obtener adjunto: ' + err.message);
  }
});

// ── PATCH/POST /api/mail/estatus (y /estado) ──────────────
// Cambia manualmente el estatus de una factura o comprobante en la Bandeja (pendiente | procesado | descartado | borrado)
async function handleUpdateEstatusBandeja(req, res) {
  try {
    if (!isAuthorizedBandejaUser(req)) {
      return res.status(403).json({ ok: false, error: 'Acceso exclusivo para el trabajador 9997.' });
    }
    const { idClave, messageId, uuid, estatus } = req.body || {};
    if (!idClave && !uuid) {
      return res.status(400).json({ ok: false, error: 'Falta identificador de la factura (idClave o uuid).' });
    }
    const valid = ['pendiente', 'procesado', 'descartado', 'borrado'];
    if (!valid.includes(estatus)) {
      return res.status(400).json({ ok: false, error: 'Estatus inválido.' });
    }

    const clave = String(uuid || idClave).trim().toUpperCase();
    const db = getDB();

    db.prepare(`
      INSERT INTO bandeja_estado (id_clave, message_id, uuid, estatus, updated_at)
      VALUES (?, ?, ?, ?, datetime('now','localtime'))
      ON CONFLICT(id_clave) DO UPDATE SET
        estatus = excluded.estatus,
        updated_at = excluded.updated_at
    `).run(clave, messageId || '', (uuid || '').toUpperCase(), estatus);

    const cloudKeys = { [clave]: true };
    if (uuid) cloudKeys[String(uuid).trim().toUpperCase()] = true;
    if (idClave) cloudKeys[String(idClave).trim().toUpperCase()] = true;

    // Persistencia rápida y definitiva en Supabase (~350ms).
    // Solo si Supabase no responde, caemos al respaldo completo en Google Drive como contingencia.
    const cloudSaved = await saveCloudBandejaEstadoEntry(cloudKeys, estatus);
    if (!cloudSaved) {
      await ensureFreshDatabaseFromDrive(true);
      const freshDb = getDB();
      freshDb.prepare(`
        INSERT INTO bandeja_estado (id_clave, message_id, uuid, estatus, updated_at)
        VALUES (?, ?, ?, ?, datetime('now','localtime'))
        ON CONFLICT(id_clave) DO UPDATE SET
          estatus = excluded.estatus,
          updated_at = excluded.updated_at
      `).run(clave, messageId || '', (uuid || '').toUpperCase(), estatus);
      await backupDatabaseToDrive();
    } else if (!process.env.VERCEL) {
      backupDatabaseToDrive().catch(() => {});
    }

    return res.json({ ok: true, idClave: clave, estatus, persisted: cloudSaved ? 'supabase' : 'drive' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}
router.patch('/estatus', handleUpdateEstatusBandeja);
router.post('/estatus', handleUpdateEstatusBandeja);
router.post('/estado', handleUpdateEstatusBandeja);

// ── DELETE /api/mail/correo/:messageId ────────────────────
// Borra permanentemente un correo completo (y todas sus facturas) de la Bandeja de Entrada
router.delete('/correo/:messageId', async (req, res) => {
  try {
    if (!isAuthorizedBandejaUser(req)) {
      return res.status(403).json({ ok: false, error: 'Acceso exclusivo para el trabajador 9997.' });
    }
    const messageId = String(req.params.messageId || '').trim();
    if (!messageId) {
      return res.status(400).json({ ok: false, error: 'Falta el messageId del correo.' });
    }

    const db = getDB();
    const upsertStmt = db.prepare(`
      INSERT INTO bandeja_estado (id_clave, message_id, uuid, estatus, updated_at)
      VALUES (?, ?, ?, 'borrado', datetime('now','localtime'))
      ON CONFLICT(id_clave) DO UPDATE SET
        estatus = 'borrado',
        updated_at = excluded.updated_at
    `);

    const cloudKeys = { [`MSG_${messageId}`.toUpperCase()]: true };
    upsertStmt.run(`MSG_${messageId}`.toUpperCase(), messageId, '');

    // También marcar como borradas todas las facturas asociadas a este correo en caché
    try {
      const cached = db.prepare('SELECT data_json FROM bandeja_cache WHERE message_id = ?').get(messageId);
      if (cached && cached.data_json) {
        const parsed = JSON.parse(cached.data_json);
        for (const f of (parsed.facturas || [])) {
          const clave = String(f.uuid || f.idClave || '').trim().toUpperCase();
          if (clave) {
            upsertStmt.run(clave, messageId, String(f.uuid || '').toUpperCase());
            cloudKeys[clave] = true;
          }
        }
      }
    } catch (e) {}

    const cloudSaved = await saveCloudBandejaEstadoEntry(cloudKeys, 'borrado');
    if (!cloudSaved) {
      backupDatabaseToDrive().catch(e => console.warn('⚠️ Error respaldando borrado de correo:', e.message));
    }

    return res.json({ ok: true, messageId });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 🤖 ALERTAS A TELÉFONO VÍA BOT DE TELEGRAM (CON ENVÍO AUTOMÁTICO DE PDF)
// ═══════════════════════════════════════════════════════════════════════════

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getTelegramConfig() {
  try {
    const db = getDB();
    const row = db.prepare("SELECT valor FROM bandeja_config WHERE clave = 'telegram_config'").get();
    if (row && row.valor) {
      return JSON.parse(row.valor);
    }
  } catch (e) {}
  return {
    botToken: process.env.TELEGRAM_BOT_TOKEN || '8377479511:AAF4cIO3ihKCpQ9cRPHSxJYm49VSCJ-49sg',
    chatId: process.env.TELEGRAM_CHAT_ID || '7579824550',
    chatName: 'Yoni Ruiz',
    botUsername: 'control_facturas_toyoter_bot',
    enabled: true,
    notifiedIds: []
  };
}

function saveTelegramConfig(cfg) {
  const db = getDB();
  db.prepare(`
    INSERT INTO bandeja_config (clave, valor, updated_at)
    VALUES ('telegram_config', ?, datetime('now','localtime'))
    ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, updated_at = excluded.updated_at
  `).run(JSON.stringify(cfg));
  // No disparar backupDatabaseToDrive() sin refresco desde telegram_config (evita sobrescribir gastos.db)
}

async function sendTelegramText(botToken, chatId, htmlText, replyMarkup = null) {
  const body = {
    chat_id: chatId,
    text: htmlText,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (replyMarkup) body.reply_markup = replyMarkup;

  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || 'Error al enviar mensaje por Telegram');
  }
  return data;
}

async function sendTelegramPdf(botToken, chatId, pdfBuffer, filename, captionHtml, replyMarkup = null) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', captionHtml.slice(0, 1020));
  form.append('parse_mode', 'HTML');
  if (replyMarkup) {
    form.append('reply_markup', JSON.stringify(replyMarkup));
  }
  const blob = new Blob([pdfBuffer], { type: 'application/pdf' });
  form.append('document', blob, filename || 'Factura.pdf');

  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
    method: 'POST',
    body: form
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || 'Error al enviar PDF por Telegram');
  }
  return data;
}

async function notifySingleEmailToTelegram(gmail, correo, cfg, isTest = false) {
  if (!cfg?.botToken || !cfg?.chatId) return;
  const facturas = correo.facturas || [];
  const extraCount = (correo.adjuntosExtra || []).length;

  for (const f of facturas) {
    const montoFmt = new Intl.NumberFormat('es-MX', {
      style: 'currency',
      currency: f.moneda || 'MXN'
    }).format(Number(f.total) || 0);

    const headerTitle = isTest
      ? '🧪 <b>PRUEBA DE ALERTA — CONTROL DE PAGOS</b>'
      : '📬 <b>NUEVA FACTURA EN BANDEJA</b>';

    const msgLines = [
      headerTitle,
      '',
      `🏢 <b>Proveedor:</b> ${escHtml(f.nombreEmisor)}`,
      `🆔 <b>RFC:</b> <code>${escHtml(f.rfcEmisor)}</code>`,
      `🧾 <b>Folio:</b> <code>${escHtml(f.folio)}</code>`,
      `💰 <b>Total:</b> <b>${escHtml(montoFmt)} ${escHtml(f.moneda || 'MXN')}</b>`,
      `📍 <b>Sucursal:</b> ${escHtml(f.sucursal || 'Toyota Chiapas')}`,
      f.concepto ? `📝 <b>Concepto:</b> ${escHtml(f.concepto.slice(0, 140))}` : '',
      `✉️ <b>Asunto:</b> ${escHtml(correo.subject || '')}`,
      `📎 <b>Archivos:</b> 1 XML${f.pdf ? ' + 1 PDF' : ''}${extraCount > 0 ? ` + ${extraCount} anexo(s)` : ''}`
    ].filter(Boolean).join('\n');

    const replyMarkup = {
      inline_keyboard: [
        [
          {
            text: '⚡ Abrir Bandeja de Entrada',
            url: 'https://control.pagos.toyoter.com'
          }
        ]
      ]
    };

    let sentWithPdf = false;
    if (f.pdf && f.pdf.attachmentId && gmail) {
      try {
        const pdfBuf = await resolveAttachmentBuffer(gmail, correo.messageId, f.pdf.attachmentId, f.pdf.filename);
        if (pdfBuf && pdfBuf.length > 0 && pdfBuf.length < 20 * 1024 * 1024) {
          await sendTelegramPdf(cfg.botToken, cfg.chatId, pdfBuf, f.pdf.filename, msgLines, replyMarkup);
          sentWithPdf = true;
        }
      } catch (pdfErr) {
        console.warn('⚠️ No se pudo adjuntar PDF a Telegram, enviando texto:', pdfErr.message);
      }
    }

    if (!sentWithPdf) {
      await sendTelegramText(cfg.botToken, cfg.chatId, msgLines, replyMarkup);
    }
  }
}

let telegramNotifyRunning = false;
async function processTelegramNotificationsForCorreos(gmail, correos) {
  if (telegramNotifyRunning) return;
  const cfg = getTelegramConfig();
  if (!cfg.enabled || !cfg.botToken || !cfg.chatId) return;
  if (!Array.isArray(correos) || correos.length === 0) return;

  telegramNotifyRunning = true;
  try {
    const notifiedSet = new Set(Array.isArray(cfg.notifiedIds) ? cfg.notifiedIds : []);

    // Si es la primera vez que corre tras activar, sembramos los IDs actuales para solo notificar facturas nuevas a partir de hoy
    if (notifiedSet.size === 0) {
      correos.forEach(c => notifiedSet.add(c.messageId));
      cfg.notifiedIds = Array.from(notifiedSet).slice(-300);
      saveTelegramConfig(cfg);
      return;
    }

    const nuevos = correos.filter(c => !notifiedSet.has(c.messageId));
    if (nuevos.length === 0) return;

    // Notificar del más antiguo al más reciente de los nuevos
    for (const nuevoCorreo of nuevos.slice().reverse()) {
      notifiedSet.add(nuevoCorreo.messageId);
      await notifySingleEmailToTelegram(gmail, nuevoCorreo, cfg, false);
    }

    cfg.notifiedIds = Array.from(notifiedSet).slice(-300);
    saveTelegramConfig(cfg);
  } finally {
    telegramNotifyRunning = false;
  }
}

// ── GET /api/mail/telegram/status ─────────────────────────
router.get('/telegram/status', (req, res) => {
  if (!isAuthorizedBandejaUser(req)) {
    return res.status(403).json({ ok: false, error: 'Exclusivo para el trabajador 9997.' });
  }
  const cfg = getTelegramConfig();
  return res.json({
    ok: true,
    configured: Boolean(cfg.botToken && cfg.chatId),
    enabled: Boolean(cfg.enabled && cfg.botToken && cfg.chatId),
    botUsername: cfg.botUsername || '',
    chatId: cfg.chatId || '',
    chatName: cfg.chatName || '',
    hasToken: Boolean(cfg.botToken)
  });
});

// ── POST /api/mail/telegram/connect ───────────────────────
// Vincula el Bot de Telegram y detecta automáticamente el Chat ID del teléfono
router.post('/telegram/connect', async (req, res) => {
  try {
    if (!isAuthorizedBandejaUser(req)) {
      return res.status(403).json({ ok: false, error: 'Exclusivo para el trabajador 9997.' });
    }
    const prevCfg = getTelegramConfig();
    const botToken = String(req.body?.botToken || prevCfg.botToken || '').trim();
    let chatId = String(req.body?.chatId || '').trim();

    if (!botToken || !botToken.includes(':')) {
      return res.status(400).json({
        ok: false,
        error: 'Ingresa un Token de Bot válido (ejemplo: 123456789:AAH...). Lo obtienes en @BotFather.'
      });
    }

    // 1. Verificar el Bot en Telegram (/getMe)
    const meRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
    const meData = await meRes.json();
    if (!meData.ok) {
      return res.status(400).json({
        ok: false,
        error: 'El Token del Bot no es válido en Telegram. Verifica que lo hayas copiado completo de @BotFather.'
      });
    }
    const botUsername = meData.result?.username || '';

    // 2. Si no se proporcionó chatId, buscar el último mensaje que Yoni le haya enviado al Bot (/getUpdates)
    let chatName = prevCfg.chatName || '';
    if (!chatId) {
      const updRes = await fetch(`https://api.telegram.org/bot${botToken}/getUpdates?limit=20`);
      const updData = await updRes.json();
      const updates = (updData.result || []).slice().reverse();
      for (const u of updates) {
        const msg = u.message || u.edited_message || u.callback_query?.message;
        if (msg && msg.chat && msg.chat.id) {
          chatId = String(msg.chat.id);
          chatName = [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ') || msg.chat.username || 'Mi Teléfono';
          break;
        }
      }
    }

    if (!chatId) {
      return res.status(400).json({
        ok: false,
        needsStartMsg: true,
        botUsername,
        error: `¡Bot @${botUsername} verificado! Ahora abre tu Bot en Telegram desde tu teléfono, presiona "Iniciar" (o envíale "Hola") y vuelve a darle clic a "Vincular mi Teléfono".`
      });
    }

    // 3. Sembrar IDs actuales de la caché para no re-notificar facturas antiguas
    const db = getDB();
    const cachedRows = db.prepare('SELECT message_id FROM bandeja_cache').all();
    const notifiedIds = Array.from(new Set([
      ...(prevCfg.notifiedIds || []),
      ...cachedRows.map(r => r.message_id)
    ])).slice(-300);

    const newCfg = {
      botToken,
      chatId,
      chatName: chatName || 'Teléfono vinculado',
      botUsername,
      enabled: true,
      notifiedIds
    };
    saveTelegramConfig(newCfg);

    // 4. Enviar mensaje de bienvenida al teléfono
    await sendTelegramText(
      botToken,
      chatId,
      [
        '✅ <b>¡Control de Pagos Toyota conectado a tu teléfono!</b>',
        '',
        'A partir de este momento recibirás aquí una notificación instantánea (con el <b>PDF de la factura adjunto</b>) cada vez que llegue una factura nueva a tu Bandeja de Entrada.'
      ].join('\n'),
      {
        inline_keyboard: [
          [{ text: '💳 Abrir Control de Pagos', url: 'https://control.pagos.toyoter.com' }]
        ]
      }
    );

    return res.json({
      ok: true,
      configured: true,
      enabled: true,
      botUsername,
      chatId,
      chatName: newCfg.chatName
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ── POST /api/mail/telegram/test ──────────────────────────
// Envía una prueba real al teléfono usando la factura más reciente de la Bandeja (con su PDF adjunto)
router.post('/telegram/test', async (req, res) => {
  try {
    if (!isAuthorizedBandejaUser(req)) {
      return res.status(403).json({ ok: false, error: 'Exclusivo para el trabajador 9997.' });
    }
    const cfg = getTelegramConfig();
    if (!cfg.botToken || !cfg.chatId) {
      return res.status(400).json({ ok: false, error: 'Primero vincula tu Bot de Telegram.' });
    }

    const client = getAuthorizedClient();
    const gmail = client ? getGoogle().gmail({ version: 'v1', auth: client }) : null;

    // Buscar el correo con factura más reciente en caché para enviar una prueba real con PDF
    const db = getDB();
    const rows = db.prepare('SELECT data_json FROM bandeja_cache ORDER BY fecha_ms DESC LIMIT 20').all();
    let sampleEmail = null;
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.data_json);
        if (parsed && Array.isArray(parsed.facturas) && parsed.facturas.length > 0) {
          const senderCheck = `${parsed.fromName || ''} ${parsed.fromEmail || ''}`.toLowerCase();
          if (!senderCheck.includes('google payments')) {
            sampleEmail = parsed;
            break;
          }
        }
      } catch (e) {}
    }

    if (sampleEmail) {
      await notifySingleEmailToTelegram(gmail, sampleEmail, cfg, true);
    } else {
      await sendTelegramText(
        cfg.botToken,
        cfg.chatId,
        '🧪 <b>Prueba de Alerta — Control de Pagos Toyota</b>\n\nTu teléfono está correctamente conectado y listo para recibir facturas nuevas.'
      );
    }

    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ── POST /api/mail/telegram/toggle ────────────────────────
router.post('/telegram/toggle', (req, res) => {
  if (!isAuthorizedBandejaUser(req)) {
    return res.status(403).json({ ok: false, error: 'Exclusivo para el trabajador 9997.' });
  }
  const cfg = getTelegramConfig();
  const { enabled, disconnect } = req.body || {};
  if (disconnect) {
    saveTelegramConfig({ botToken: '', chatId: '', chatName: '', botUsername: '', enabled: false, notifiedIds: [] });
    return res.json({ ok: true, configured: false, enabled: false });
  }
  cfg.enabled = Boolean(enabled);
  saveTelegramConfig(cfg);
  return res.json({ ok: true, configured: Boolean(cfg.botToken && cfg.chatId), enabled: cfg.enabled });
});

// ── Monitoreo Automático en el Servidor cada 60 segundos (deshabilitado en Vercel/Render para evitar conflictos de BD) ──
if (!process.env.VERCEL && !process.env.RENDER) setInterval(async () => {
  try {
    const cfg = getTelegramConfig();
    if (!cfg.enabled || !cfg.botToken || !cfg.chatId) return;
    const client = getAuthorizedClient();
    if (!client) return;

    const gmail = getGoogle().gmail({ version: 'v1', auth: client });
    const listRes = await gmail.users.messages.list({
      userId: 'me',
      q: 'has:attachment (filename:xml OR filename:zip) -from:payments-noreply@google.com -"Google Payments"',
      maxResults: 8
    });
    const messages = listRes?.data?.messages || [];
    if (messages.length === 0) return;

    const notifiedSet = new Set(Array.isArray(cfg.notifiedIds) ? cfg.notifiedIds : []);
    const candidates = messages.filter(m => !notifiedSet.has(m.id));
    if (candidates.length === 0) return;

    const nuevosCorreos = [];
    for (const m of candidates) {
      try {
        const msgRes = await gmail.users.messages.get({ userId: 'me', id: m.id, format: 'full' });
        const msgData = msgRes.data;
        const headers = msgData.payload?.headers || [];
        const subject = getHeader(headers, 'Subject') || '(Sin asunto)';
        const fromRaw = getHeader(headers, 'From');
        const toRaw = getHeader(headers, 'To');
        const sender = parseSender(fromRaw);
        const senderCheck = `${sender.name} ${sender.email} ${subject}`.toLowerCase();
        if (senderCheck.includes('google payments') || senderCheck.includes('payments-noreply@google.com')) {
          notifiedSet.add(m.id);
          continue;
        }

        const rawPartsAll = extractPartsRecursive(msgData.payload);
        const allParts = [];
        const seenKeys = new Set();
        for (const p of rawPartsAll) {
          if (/\.zip$/i.test(p.filename)) {
            const zipBuf = await fetchAttachmentBuffer(gmail, m.id, p);
            if (zipBuf) {
              for (const entry of extractZipBuffer(zipBuf)) {
                const k = `${entry.filename.toLowerCase()}::${entry.size}`;
                if (seenKeys.has(k)) continue;
                seenKeys.add(k);
                allParts.push({
                  filename: entry.filename,
                  mimeType: entry.mimeType,
                  attachmentId: `ZIP_${p.attachmentId}:::${encodeURIComponent(entry.entryPath)}`,
                  preloadedBuffer: entry.buffer,
                  size: entry.size
                });
              }
            }
          } else {
            const k = `${p.filename.toLowerCase()}::${p.size}`;
            if (!seenKeys.has(k)) {
              seenKeys.add(k);
              allParts.push(p);
            }
          }
        }

        const xmlParts = allParts.filter(p => /\.xml$/i.test(p.filename));
        const pdfParts = allParts.filter(p => /\.pdf$/i.test(p.filename));
        const otherParts = allParts.filter(p => !/\.xml$/i.test(p.filename) && !/\.pdf$/i.test(p.filename));

        if (xmlParts.length === 0) {
          notifiedSet.add(m.id);
          continue;
        }

        const xmlItems = [];
        for (const xp of xmlParts) {
          const buf = xp.preloadedBuffer || await fetchAttachmentBuffer(gmail, m.id, xp);
          const cfdi = buf ? await parseCFDIXmlBuffer(buf) : null;
          const sucursal = detectSucursal(cfdi, subject, toRaw, msgData.snippet);
          xmlItems.push({ messageId: m.id, part: xp, cfdi, sucursal });
        }

        const { facturas, adjuntosExtra } = pairXmlsAndPdfs(xmlItems, pdfParts, otherParts);
        const facturasSinGoogle = facturas.filter(f => {
          const em = `${f.nombreEmisor || ''} ${f.rfcEmisor || ''}`.toUpperCase();
          return !em.includes('GOOGLE CLOUD') && !em.includes('GCM221031837');
        });
        if (facturasSinGoogle.length > 0) {
          nuevosCorreos.push({
            messageId: m.id,
            subject,
            fromName: sender.name,
            fromEmail: sender.email,
            facturas: facturasSinGoogle,
            adjuntosExtra
          });
        } else {
          notifiedSet.add(m.id);
        }
      } catch (e) {}
    }

    if (nuevosCorreos.length > 0) {
      await processTelegramNotificationsForCorreos(gmail, nuevosCorreos);
    } else {
      cfg.notifiedIds = Array.from(notifiedSet).slice(-300);
      saveTelegramConfig(cfg);
    }
  } catch (err) {
    console.warn('⚠️ Error en monitor automático Telegram:', err.message);
  }
}, 60000);

// ── BANDEJA DE COMPROBANTES DE PAGO (TOYOTA CHIAPAS ORIENTE / MATRIZ) ─────────

const PROVEEDOR_ALIASES = {
  ADACH: ['ASOCIACION DE DISTRIBUIDORES DE AUTOMOVILES DE CHIAPAS', 'ADACH'],
  GREENBOX: ['YAXALOSIL Y SUSTENTABILIDAD AMBIENTAL GREENBOX', 'YAXALOSIL SUSTENTABILIDAD AMBIENTAL GREENBOX', 'GREENBOX'],
  YAXALOSIL: ['YAXALOSIL Y SUSTENTABILIDAD AMBIENTAL GREENBOX', 'YAXALOSIL SUSTENTABILIDAD AMBIENTAL GREENBOX'],
  REHABILITACIONES: ['REHABILITACIONES Y REMODELACIONES INGENIA', 'INGENIA'],
  INGENIA: ['REHABILITACIONES Y REMODELACIONES INGENIA'],
  ROGELIO: ['ROGELIO ROQUE DOMINGUEZ'],
  OFIMAGEN: ['OFIMAGEN'],
  'GRUPO MC': ['GRUPO MC SEGURIDAD Y TECNOLOGIA'],
  PATTISON: ['ANUNCIOS PATTISON'],
  TRITON: ['SAMUEL YANEZ GONZALEZ', 'SAMUEL YAÑEZ GONZALEZ'],
  SAMUEL: ['SAMUEL YANEZ GONZALEZ', 'SAMUEL YAÑEZ GONZALEZ'],
  ENMEDIO: ['ENMEDIO COMUNICACION DIGITAL MEXICO', 'ENMEDIO COMUNICACION DIGITAL DE MEXICO'],
  'ANA MARIA': ['ANA MARIA AGUILAR GOMEZ'],
  MANUEL: ['MANUEL DE JESUS GUTIERREZ HERNANDEZ'],
  GLORIA: ['GLORIA ELIZABETH GUZMAN HERNANDEZ'],
  LUIS: ['LUIS ARMANDO IBARRA YAMAMOTO'],
  YAMAMOTO: ['LUIS ARMANDO IBARRA YAMAMOTO'],
  LIZBETH: ['LIZBETH MAZA ORDONEZ', 'LIZBETH MAZA ORDOÑEZ'],
  HUGO: ['HUGO ENRIQUE GARCIA TOVILLA'],
  ALSE: ['ALSE MEXICANA'],
  SEFESO: ['SEFESO']
};

function normalizeSearchText(str = '') {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseComprobantePdfInfo(filename = '', subject = '') {
  const base = String(filename || '').replace(/\.pdf$/i, '').trim();
  let operacion = '';
  let proveedorRaw = '';
  let monto = 0;
  let isTreasuryFormat = false;

  // Formato estándar Tesorería Grupo Farrera: "549598t_549598 ROGELIO,ROQUE 6940.pdf"
  const m1 = base.match(/^(\d+[a-z]?_\d+)\s+(.+?)\s+\$?([\d,]+(?:\.\d+)?)$/i);
  if (m1) {
    operacion = m1[1].trim();
    proveedorRaw = m1[2].replace(/[,_]+/g, ' ').trim();
    monto = parseFloat(m1[3].replace(/,/g, '')) || 0;
    isTreasuryFormat = true;
  } else {
    // Alternativo: "549598 PROVEEDOR 6940"
    const m2 = base.match(/^(\d{5,})\s+(.+?)\s+\$?([\d,]+(?:\.\d+)?)$/i);
    if (m2) {
      operacion = m2[1].trim();
      proveedorRaw = m2[2].replace(/[,_]+/g, ' ').trim();
      monto = parseFloat(m2[3].replace(/,/g, '')) || 0;
      isTreasuryFormat = true;
    } else {
      // Buscar monto en el nombre o en el asunto
      const mMontoFile = base.match(/\$?\b([\d]{1,3}(?:,[\d]{3})+(?:\.\d{1,2})?|[\d]{3,7}(?:\.\d{1,2}))\b$/);
      if (mMontoFile) {
        monto = parseFloat(mMontoFile[1].replace(/,/g, '')) || 0;
        proveedorRaw = base.slice(0, mMontoFile.index).replace(/[,_-]+/g, ' ').trim();
      } else {
        const mMontoSubj = String(subject || '').match(/\$\s*([\d,]+(?:\.\d{1,2})?)/);
        if (mMontoSubj) {
          monto = parseFloat(mMontoSubj[1].replace(/,/g, '')) || 0;
        }
        proveedorRaw = base.replace(/[,_-]+/g, ' ').trim();
      }
    }
  }

  // Detectar Folio si viene en el asunto (ej. "Folio 31650" o "Folio: A1375")
  let folioDetectado = '';
  const mFolio = String(subject || '').match(/\bfolio[:\s#*-]+([A-Za-z0-9-]+)/i);
  if (mFolio) {
    folioDetectado = mFolio[1].trim();
  }

  return {
    operacion,
    proveedorDetectado: proveedorRaw || base,
    montoDetectado: monto,
    folioDetectado,
    isTreasuryFormat
  };
}

function isNonReceiptDocument(filename = '', subject = '') {
  const upperFile = normalizeSearchText(filename);
  const upperSubj = normalizeSearchText(subject);
  const ignorePatterns = [
    'CONSTANCIA',
    'OPINION',
    '32D',
    '32 D',
    'CHECK LIST',
    'CHECKLIST',
    'PROTOCOLO',
    'DECLARACION',
    'BOLETIN',
    'INCENTIVOS',
    'CARATULA',
    'REGISTRO REUNION',
    'COTIZACION',
    'PROGRAMACION CURSOS',
    'NOMINA',
    'IDENTIFICACION',
    'CURP',
    'CEDULA',
    'DOMICILIO',
    'CONTRATO',
    'CARTA DE USO',
    'ESQUEMA DE CALIFICACION',
    'ACTIVIDADES 4T',
    'VTS ',
    'RECEIPT ',
    'INVOICE '
  ];
  for (const pat of ignorePatterns) {
    if (upperFile.includes(pat)) return true;
  }
  if (upperSubj.includes('ACTUALIZACION DE CONTRATO') || upperSubj.includes('RENOVACION DE CONTRATO') || upperSubj.includes('CHECK LIST')) {
    return true;
  }
  return false;
}

function findBestGastoForComprobante(info, fechaCorreoMs, gastosOriente) {
  const normProv = normalizeSearchText(info.proveedorDetectado);
  const provTokens = normProv.split(' ').filter(t => t.length >= 3 && !['DE', 'DEL', 'LOS', 'LAS', 'PARA', 'POR', 'CON', 'SA', 'CV', 'SAPI'].includes(t));

  // Expandir posibles nombres oficiales vía diccionario de alias
  const aliasTargets = [];
  for (const [key, list] of Object.entries(PROVEEDOR_ALIASES)) {
    if (normProv.includes(key)) {
      list.forEach(item => aliasTargets.push(normalizeSearchText(item)));
    }
  }

  // La factura debe haberse emitido a más tardar el mismo día en que llegó el comprobante de pago (hora México)
  const maxInvoiceDateStr = fechaCorreoMs
    ? new Date(fechaCorreoMs - 6 * 3600 * 1000).toISOString().slice(0, 10)
    : '2099-12-31';

  let bestCandidate = null;
  let bestScore = 0;

  for (const g of gastosOriente) {
    let score = 0;
    const gProv = normalizeSearchText(g.proveedor);
    const gFolio = normalizeSearchText(g.folio);
    const gMonto = parseFloat(g.monto) || 0;
    const gFecha = String(g.fecha_factura || g.fecha_solicitud || '').slice(0, 10);

    // Si la factura se emitió días después de que llegó este comprobante de pago, no puede ser el pago de esa factura futura
    if (gFecha && gFecha > maxInvoiceDateStr) {
      continue;
    }

    // 1. Coincidencia exacta de Folio en el asunto (ej. "Folio 31650")
    if (info.folioDetectado && gFolio && gFolio === normalizeSearchText(info.folioDetectado)) {
      score += 70;
    }

    // 2. Coincidencia de Monto
    if (info.montoDetectado > 0 && gMonto > 0) {
      const diff = Math.abs(gMonto - info.montoDetectado);
      if (diff < 0.05) {
        score += 65;
      } else if (diff <= 1.0) {
        score += 45;
      }
    }

    // 3. Coincidencia de Proveedor (directa o por alias)
    let provMatched = false;
    if (normProv && gProv) {
      if (gProv.includes(normProv) || normProv.includes(gProv)) {
        score += 50;
        provMatched = true;
      } else if (aliasTargets.some(a => gProv.includes(a) || a.includes(gProv))) {
        score += 50;
        provMatched = true;
      } else if (provTokens.length > 0) {
        const hitCount = provTokens.filter(t => gProv.includes(t)).length;
        if (hitCount > 0) {
          score += Math.min(45, hitCount * 22);
          provMatched = true;
        }
      }
    }

    // Para considerar un emparejamiento válido, debe coincidir el proveedor (o el folio explícito)
    if (!provMatched && (!info.folioDetectado || gFolio !== normalizeSearchText(info.folioDetectado))) {
      continue;
    }

    // Preferir la factura cuya fecha sea más cercana a la fecha del comprobante de pago
    if (gFecha && fechaCorreoMs) {
      const gMs = new Date(gFecha + 'T12:00:00Z').getTime();
      const daysDiff = Math.max(0, (fechaCorreoMs - gMs) / 86400000);
      if (daysDiff <= 45) {
        score += Math.max(0, 15 - Math.floor(daysDiff / 3));
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestCandidate = g;
    }
  }

  if (bestScore >= 60 && bestCandidate) {
    return { gasto: bestCandidate, score: bestScore };
  }
  return null;
}

// ── GET /api/mail/comprobantes ────────────────────────────
router.get('/comprobantes', async (req, res) => {
  try {
    if (!isAuthorizedBandejaUser(req)) {
      return res.status(403).json({ ok: false, error: 'La Bandeja de Comprobantes es exclusiva para el trabajador 9997.' });
    }
    const client = getAuthorizedClient();
    if (!client) {
      return res.status(401).json({
        ok: false,
        needsAuth: true,
        error: 'Google no está autorizado. Conecta tu cuenta para leer la Bandeja de Comprobantes.'
      });
    }

    const { mes = 'todos', anio = 'todos', limit = '40' } = req.query;
    const maxResults = Math.min(Math.max(parseInt(limit, 10) || 40, 5), 60);

    // Buscar correos con PDFs o ZIPs de comprobantes de pago de Toyota Chiapas (Oriente/Matriz), excluyendo Poniente
    let gmailQuery = 'has:attachment (filename:pdf OR filename:zip) (from:cxp@toyotachiapas.com OR from:kaizen@toyotachiapas.com OR from:chiapastoyota@gmail.com OR subject:comprobante OR subject:comprobantes OR "t_") -from:coord.admin@toyotafarreraponiente.mx -from:payments-noreply@google.com';

    if (anio && anio !== 'todos') {
      const y = parseInt(anio, 10);
      if (!isNaN(y)) {
        if (mes && mes !== 'todos') {
          const m = parseInt(mes, 10);
          if (!isNaN(m) && m >= 1 && m <= 12) {
            const startDate = new Date(Date.UTC(y, m - 1, 1));
            startDate.setUTCDate(startDate.getUTCDate() - 1);
            const endDate = new Date(Date.UTC(y, m, 2));
            const fmt = d => `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
            gmailQuery += ` after:${fmt(startDate)} before:${fmt(endDate)}`;
          }
        } else {
          gmailQuery += ` after:${y - 1}/12/31 before:${y + 1}/01/02`;
        }
      }
    }

    const gmail = getGoogle().gmail({ version: 'v1', auth: client });
    const listRes = await gmail.users.messages.list({
      userId: 'me',
      q: gmailQuery,
      maxResults
    });

    const messages = listRes?.data?.messages || [];
    await ensureFreshDatabaseFromDrive(false);
    const db = getDB();

    // Cargar gastos de Toyota Chiapas (Oriente / Matriz) para emparejamiento automático
    const allGastos = db.prepare(`
      SELECT id, uuid, fecha_factura, fecha_solicitud, proveedor, folio, monto, concepto, estatus, sucursal, categoria, comprobante_pago_url
      FROM gastos
      ORDER BY fecha_factura DESC, created_at DESC
    `).all();

    const gastosOriente = allGastos.filter(g => {
      const suc = String(g.sucursal || '').trim();
      const cat = String(g.categoria || '').trim().toUpperCase();
      if (suc === 'Toyota Farrera Poniente' || cat === 'TOYOTA PONIENTE') return false;
      return true;
    });

    const estadosRows = db.prepare('SELECT id_clave, message_id, estatus, uuid FROM bandeja_estado').all();
    const estadoByClave = new Map();
    const gastoManualByClave = new Map();
    for (const e of estadosRows) {
      if (e.id_clave) {
        estadoByClave.set(String(e.id_clave).trim().toUpperCase(), e.estatus);
        if (e.uuid) gastoManualByClave.set(String(e.id_clave).trim().toUpperCase(), e.uuid);
      }
    }
    const cloudBandejaComp = await loadCloudBandejaEstado();
    for (const [k, st] of Object.entries(cloudBandejaComp.estados || {})) {
      const cleanK = String(k || '').trim().toUpperCase();
      if (cleanK && st) estadoByClave.set(cleanK, st);
    }

    const comprobantesList = [];
    const BATCH_SIZE = 6;

    for (let i = 0; i < messages.length; i += BATCH_SIZE) {
      const slice = messages.slice(i, i + BATCH_SIZE);
      const batchRes = await Promise.all(slice.map(async (m) => {
        try {
          const msgRes = await gmail.users.messages.get({
            userId: 'me',
            id: m.id,
            format: 'full'
          });
          const msgData = msgRes.data;
          const headers = msgData.payload?.headers || [];
          const subject = getHeader(headers, 'Subject') || '(Sin asunto)';
          const fromHeader = getHeader(headers, 'From');
          const sender = parseSender(fromHeader);
          const fechaMs = parseInt(msgData.internalDate || '0', 10) || Date.now();

          const fromLower = (sender.email || '').toLowerCase();
          const subjUpper = normalizeSearchText(subject);

          // Excluir Poniente
          if (fromLower.includes('toyotafarreraponiente') || (subjUpper.includes('PONIENTE') && !subjUpper.includes('CHIAPAS'))) {
            return [];
          }

          const rawParts = extractPartsRecursive(msgData.payload);
          if (rawParts.length === 0) return [];

          // Si el correo contiene facturas XML, es un correo de factura nueva (va en Bandeja de Entrada, no en Comprobantes)
          const hasXml = rawParts.some(p => /\.xml$/i.test(p.filename));
          if (hasXml) return [];

          // Expandir PDFs sueltos o dentro de ZIP
          const pdfParts = [];
          for (const p of rawParts) {
            if (/\.pdf$/i.test(p.filename)) {
              pdfParts.push(p);
            } else if (/\.zip$/i.test(p.filename)) {
              const zipBuf = await fetchPartBuffer(gmail, m.id, p);
              if (zipBuf) {
                const entries = extractZipBuffer(zipBuf);
                for (const entry of entries) {
                  if (/\.pdf$/i.test(entry.filename)) {
                    pdfParts.push({
                      filename: entry.filename,
                      mimeType: 'application/pdf',
                      attachmentId: `ZIP_${p.attachmentId}:::${encodeURIComponent(entry.entryPath)}`,
                      size: entry.size
                    });
                  }
                }
              }
            }
          }

          if (pdfParts.length === 0) return [];

          const isFromCxp = fromLower.includes('cxp@toyotachiapas.com');
          const hasComprobanteSubj = subjUpper.includes('COMPROBANTE DE PAGO') || subjUpper.includes('COMPROBANTES DE PAGO') || subjUpper.startsWith('PAGO ');

          const items = [];
          for (const pdf of pdfParts) {
            if (isNonReceiptDocument(pdf.filename, subject)) continue;

            const info = parseComprobantePdfInfo(pdf.filename, subject);
            // Solo incluir si tiene formato de tesorería (ej. 549598t_549598 ...) o viene de CXP / asunto explícito de comprobante de pago
            if (!info.isTreasuryFormat && !isFromCxp && !hasComprobanteSubj) {
              continue;
            }

            const idClave = `COMP_${m.id}_${pdf.filename}`.toUpperCase();
            const manualEstado = estadoByClave.get(idClave) || null;
            if (manualEstado === 'borrado') continue;

            // Verificar si ya se vinculó manualmente o por emparejamiento automático
            let matchedGasto = null;
            const linkedGastoId = gastoManualByClave.get(idClave);
            if (linkedGastoId) {
              matchedGasto = gastosOriente.find(g => g.id === linkedGastoId) || null;
            }
            if (!matchedGasto) {
              const best = findBestGastoForComprobante(info, fechaMs, gastosOriente);
              if (best) matchedGasto = best.gasto;
            }

            let estatus = 'pendiente';
            if (manualEstado === 'descartado') {
              estatus = 'descartado';
            } else if (matchedGasto && matchedGasto.estatus === 'pagado' && matchedGasto.comprobante_pago_url) {
              estatus = 'procesado';
            }

            items.push({
              idClave,
              messageId: m.id,
              attachmentId: pdf.attachmentId,
              filename: pdf.filename,
              size: pdf.size || 0,
              subject,
              fromName: sender.name,
              fromEmail: sender.email,
              fechaMs,
              operacion: info.operacion,
              proveedorDetectado: info.proveedorDetectado,
              montoDetectado: info.montoDetectado,
              folioDetectado: info.folioDetectado,
              estatus,
              gastoSugerido: matchedGasto
                ? {
                    id: matchedGasto.id,
                    proveedor: matchedGasto.proveedor,
                    folio: matchedGasto.folio,
                    monto: matchedGasto.monto,
                    fecha_factura: matchedGasto.fecha_factura,
                    concepto: matchedGasto.concepto,
                    estatus: matchedGasto.estatus,
                    comprobante_pago_url: matchedGasto.comprobante_pago_url
                  }
                : null
            });
          }

          return items;
        } catch (e) {
          return [];
        }
      }));

      for (const arr of batchRes) {
        if (Array.isArray(arr) && arr.length > 0) {
          comprobantesList.push(...arr);
        }
      }
    }

    // Filtrar por año y mes exactos en hora de México si se seleccionó filtro
    const filtered = comprobantesList.filter(item => {
      if (anio && anio !== 'todos') {
        const d = new Date(item.fechaMs - 6 * 3600 * 1000);
        if (String(d.getUTCFullYear()) !== String(anio)) return false;
        if (mes && mes !== 'todos') {
          const mStr = String(d.getUTCMonth() + 1).padStart(2, '0');
          if (mStr !== String(mes).padStart(2, '0')) return false;
        }
      }
      return true;
    });

    filtered.sort((a, b) => b.fechaMs - a.fechaMs);

    // Lista de gastos de Toyota Chiapas (Oriente) para el selector manual/sugerido en cada tarjeta
    const gastosDisponibles = gastosOriente.slice(0, 120).map(g => ({
      id: g.id,
      proveedor: g.proveedor,
      folio: g.folio,
      monto: g.monto,
      fecha_factura: g.fecha_factura,
      estatus: g.estatus,
      comprobante_pago_url: g.comprobante_pago_url
    }));

    return res.json({
      ok: true,
      comprobantes: filtered,
      gastosDisponibles
    });
  } catch (err) {
    console.error('🔥 Error en GET /api/mail/comprobantes:', err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ── POST /api/mail/comprobantes/vincular ──────────────────
// Toma un PDF de la Bandeja de Comprobantes, lo sube a la carpeta del proveedor en Google Drive,
// actualiza comprobante_pago_url y estatus='pagado' en Control de Gastos y sincroniza Google Sheets.
router.post('/comprobantes/vincular', async (req, res) => {
  try {
    if (!isAuthorizedBandejaUser(req)) {
      return res.status(403).json({ ok: false, error: 'Exclusivo para el trabajador 9997.' });
    }
    const { messageId, attachmentId, filename, gastoId, idClave } = req.body || {};
    if (!messageId || !attachmentId || !gastoId) {
      return res.status(400).json({ ok: false, error: 'Faltan datos para vincular el comprobante (messageId, attachmentId, gastoId).' });
    }

    await ensureFreshDatabaseFromDrive(true);
    const db = getDB();
    const gasto = db.prepare('SELECT * FROM gastos WHERE id = ?').get(gastoId);
    if (!gasto) {
      return res.status(404).json({ ok: false, error: 'No se encontró el gasto seleccionado en Control de Gastos.' });
    }

    const client = getAuthorizedClient();
    if (!client) {
      return res.status(401).json({ ok: false, error: 'Google no está autorizado.' });
    }

    const gmail = getGoogle().gmail({ version: 'v1', auth: client });
    const drive = getGoogle().drive({ version: 'v3', auth: client });

    // 1. Descargar el PDF del comprobante desde Gmail
    const pdfBuffer = await resolveAttachmentBuffer(gmail, messageId, attachmentId, filename || 'comprobante.pdf');
    if (!pdfBuffer || pdfBuffer.length === 0) {
      return res.status(404).json({ ok: false, error: 'No se pudo descargar el PDF del comprobante desde Gmail.' });
    }

    // 2. Buscar o crear la carpeta del proveedor en Google Drive
    const rootFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID || '1i0gZJ2kSI6_7pt9fIWrDkk-s3EIWOxVc';
    const safeProvName = String(gasto.proveedor || 'PROVEEDOR').replace(/'/g, "\\'");
    const searchRes = await drive.files.list({
      q: `'${rootFolderId}' in parents and name='${safeProvName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
      fields: 'files(id)'
    });

    let folderId;
    if (searchRes.data.files && searchRes.data.files.length > 0) {
      folderId = searchRes.data.files[0].id;
    } else {
      const newFolder = await drive.files.create({
        requestBody: {
          name: gasto.proveedor || 'PROVEEDOR',
          mimeType: 'application/vnd.google-apps.folder',
          parents: [rootFolderId]
        },
        fields: 'id'
      });
      folderId = newFolder.data.id;
    }

    // 3. Subir el PDF a Drive con el formato estándar PAGO_<folio>_<filename>
    const cleanFilename = filename || 'Comprobante_Pago.pdf';
    const driveFileName = `PAGO_${gasto.folio || 'S-F'}_${cleanFilename}`;
    const safeDriveFileName = driveFileName.replace(/'/g, "\\'");

    // Reutilizar o actualizar si ya existe el mismo archivo en la carpeta del proveedor
    let webViewLink = '';
    const existingFileRes = await drive.files.list({
      q: `'${folderId}' in parents and name='${safeDriveFileName}' and trashed=false`,
      fields: 'files(id, webViewLink)'
    });

    if (existingFileRes.data.files && existingFileRes.data.files.length > 0) {
      const existingFile = existingFileRes.data.files[0];
      const updRes = await drive.files.update({
        fileId: existingFile.id,
        media: {
          mimeType: 'application/pdf',
          body: require('stream').Readable.from(pdfBuffer)
        },
        fields: 'id, webViewLink'
      });
      webViewLink = updRes.data.webViewLink || existingFile.webViewLink;
    } else {
      const driveRes = await drive.files.create({
        requestBody: {
          name: driveFileName,
          parents: [folderId]
        },
        media: {
          mimeType: 'application/pdf',
          body: require('stream').Readable.from(pdfBuffer)
        },
        fields: 'id, webViewLink'
      });
      webViewLink = driveRes.data.webViewLink;
    }

    // 4. Actualizar gasto a PAGADO y guardar registro en bandeja_estado de forma atómica y merge-safe
    const updatedGasto = await withFreshGastosWrite((freshDb, ctx) => {
      ctx.touchedId = gastoId;
      freshDb.prepare("UPDATE gastos SET comprobante_pago_url = ?, estatus = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(webViewLink, 'pagado', gastoId);

      if (idClave) {
        freshDb.prepare(`
          INSERT INTO bandeja_estado (id_clave, uuid, message_id, estatus, updated_at)
          VALUES (?, ?, ?, 'procesado', datetime('now','localtime'))
          ON CONFLICT(id_clave) DO UPDATE SET uuid = excluded.uuid, estatus = 'procesado', updated_at = datetime('now','localtime')
        `).run(String(idClave).trim().toUpperCase(), gastoId, messageId);
      }

      return freshDb.prepare('SELECT id, proveedor, folio, monto, fecha_factura, concepto, estatus, comprobante_pago_url FROM gastos WHERE id = ?').get(gastoId);
    });

    if (idClave) {
      saveCloudBandejaEstadoEntry({ [String(idClave).trim().toUpperCase()]: true }, 'procesado').catch(() => {});
    }

    return res.json({
      ok: true,
      url: webViewLink,
      gastoId,
      proveedor: gasto.proveedor,
      folio: gasto.folio,
      gasto: updatedGasto
    });
  } catch (err) {
    console.error('🔥 Error en POST /api/mail/comprobantes/vincular:', err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Rutas Legacy Apple Mail ───────────────────────────────
function searchMailAppleScript(searchTerm) {
  const script = `
tell application "Mail"
  set results to {}
  set allBoxes to every mailbox of every account
  repeat with boxList in allBoxes
    repeat with aBox in boxList
      try
        set theMessages to (messages of aBox whose subject contains "${searchTerm}" or sender contains "${searchTerm}")
        repeat with aMsg in theMessages
          set end of results to {subject:(subject of aMsg), sender:(sender of aMsg), dateSent:(date sent of aMsg) as string, msgId:(message id of aMsg)}
        end repeat
      end try
    end repeat
  end repeat
  return results
end tell`;
  try {
    const out = execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`, { timeout: 20000 }).toString();
    return out.trim();
  } catch (e) {
    throw new Error('AppleScript falló: ' + e.message);
  }
}

function printMailAppleScript(subject) {
  const script = `
tell application "Mail"
  set targetMsg to missing value
  repeat with aAccount in accounts
    repeat with aBox in mailboxes of aAccount
      try
        set msgs to (messages of aBox whose subject contains "${subject}")
        if (count of msgs) > 0 then
          set targetMsg to item 1 of msgs
          exit repeat
        end if
      end try
    end repeat
    if targetMsg is not missing value then exit repeat
  end repeat
  if targetMsg is not missing value then
    set theWindow to open for reading targetMsg
    tell application "System Events"
      keystroke "p" using command down
      delay 2
      key code 36
    end tell
  end if
end tell`;
  try {
    execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`, { timeout: 30000 });
    return true;
  } catch (e) {
    throw new Error('No se pudo imprimir: ' + e.message);
  }
}

router.post('/buscar', (req, res) => {
  const { searchTerm } = req.body;
  if (!searchTerm) return res.status(400).json({ ok: false, error: 'Falta el término de búsqueda' });

  try {
    const raw = searchMailAppleScript(searchTerm);
    const found = raw.length > 10;
    return res.json({ ok: true, encontrado: found, raw, mensaje: found ? 'Correo encontrado en Apple Mail' : 'No se encontró ningún correo con ese término' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/imprimir', (req, res) => {
  const { subject } = req.body;
  if (!subject) return res.status(400).json({ ok: false, error: 'Falta el asunto del correo' });

  try {
    printMailAppleScript(subject);
    return res.json({ ok: true, mensaje: 'Correo enviado a impresión desde Apple Mail' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
