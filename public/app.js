// ─────────────────────────────────────────────────────────────────────────────
// Gestor de Facturas — Frontend App  v2
// ─────────────────────────────────────────────────────────────────────────────

// ── State ─────────────────────────────────────────────────────────────────────
const state = {
  xmlFile: null, pdfFile: null,
  cfdi: null,           // parsed CFDI fields
  satOk: false,         // step 2 done
  driveOk: false,       // step 3 done
  buzonOk: false,       // step 4 done
  mailSubject: null,    // step 5
  mailOk: false,
  portalOk: false,      // step 6
  selectedSheetId: null,// step 7
  sucursalFolderId: null, // Save selected branch
  currentSessionId: null  // For Captcha Relay
};

const TOTAL_STEPS = 4; // Archivos, SAT, Drive, Contrarecibo
const STEP_MAP = [0, 1, 2, 3]; // Mapping of logical index to HTML element IDs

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

// ── Helpers: dropzone ─────────────────────────────────────────────────────────
function setupDrop(dzId, inputId, tagId, nameId, key) {
  const dz = document.getElementById(dzId);
  dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('over'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('over'));
  dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('over'); handleFilePick(e.dataTransfer.files[0], tagId, nameId, key); });
  document.getElementById(inputId).addEventListener('change', function() { handleFilePick(this.files[0], tagId, nameId, key); });
}

function handleFilePick(file, tagId, nameId, key) {
  if (!file) return;
  state[key] = file;
  document.getElementById(nameId).textContent = file.name;
  document.getElementById(tagId).classList.add('show');
}

setupDrop('dz-xml', 'inp-xml', 'tag-xml', 'name-xml', 'xmlFile');
setupDrop('dz-pdf', 'inp-pdf', 'tag-pdf', 'name-pdf', 'pdfFile');

// Debug duplicate check directly
async function debugDupeCheck(uuid) {
  try {
     const r = await fetch(`/api/gastos/check/${uuid}`);
     const d = await r.json();
     console.log('Dupe check for', uuid, ':', d);
     return d.exists;
  } catch(e) { console.error('Dupe check fetch error:', e); return false; }
}

// Register Chart.js Plugin
if (window.ChartDataLabels) {
  Chart.register(ChartDataLabels);
}

// Initialize UI and State
document.addEventListener('DOMContentLoaded', () => {
  const catSel = document.getElementById('inp-categoria');
  if (catSel) {
    CATEGORIAS.forEach(c => {
      const o = document.createElement('option');
      o.value = c;
      o.textContent = c;
      if (c === 'OTROS') o.selected = true;
      catSel.appendChild(o);
    });
  }

  // Sync Branch selection
  const sucSel = document.getElementById('inp-sucursal');
  if (sucSel) {
    state.sucursalFolderId = sucSel.value;
    sucSel.addEventListener('change', e => {
      state.sucursalFolderId = e.target.value;
      console.log('Sucursal cambiada:', state.sucursalFolderId);
    });
  }
});

// ── Helpers: UI ───────────────────────────────────────────────────────────────
function showErr(id, msg) {
  const el = document.getElementById(id);
  if (!el) return console.warn('showErr: element not found', id);
  el.classList.add('show');
  const msgEl = el.querySelector('span:last-child');
  if (msgEl) msgEl.textContent = msg;
}
function hideErr(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('show');
}
function setLoading(btnId, spinId, loading) {
  const btn=document.getElementById(btnId), spin=document.getElementById(spinId);
  btn.disabled=loading; spin.style.display=loading?'inline-block':'none';
}

// ── Main view switching ───────────────────────────────────────────────────────
function switchMainView(view) {
  document.querySelectorAll('.main-tab').forEach(t => t.classList.toggle('active', t.dataset.view === view));
  document.querySelectorAll('.main-view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  if (view === 'gastos') loadGastos();
  if (view === 'bandeja') loadBandeja();
  if (view === 'comprobantes') loadComprobantes();
  if (view === 'buzon') loadBuzonConfirmaciones();
}

// ── Step navigation ───────────────────────────────────────────────────────────
function goTo(n) {
  // n is the logical step index (0 to 4)
  if (n < 0 || n >= STEP_MAP.length) return;
  
  const realStepId = STEP_MAP[n];
  const targetPanel = document.getElementById('step-' + realStepId);
  if (!targetPanel) return;

  document.querySelectorAll('.step-panel').forEach(p => p.classList.remove('active'));
  targetPanel.classList.add('active');

  const pct = Math.round(((n+1)/TOTAL_STEPS)*100);
  document.getElementById('prog-fill').style.width = pct+'%';
  
  // Update dots and labels
  STEP_MAP.forEach((id, idx) => {
    const dot = document.getElementById('dot-' + id);
    const lbl = document.getElementById('lbl-' + id);
    if (!dot) return;
    dot.className = 'dot' + (idx < n ? ' done' : idx === n ? ' active' : '');
    if (lbl) lbl.className = 'step-label' + (idx < n ? ' done' : idx === n ? ' active' : '');
  });

  // Special behavior
  if (n === 2) {
    if (typeof buscarConfirmacionBuzonFlujo === 'function') {
      buscarConfirmacionBuzonFlujo(true);
    }
  }
  if (n === 3) {
    // We are in Paso 4 (logical 4, index 3)
    const sucName = document.getElementById('inp-sucursal').options[document.getElementById('inp-sucursal').selectedIndex].text;
    const indicator = document.getElementById('active-branch-name');
    if (indicator) indicator.textContent = sucName;
    loadSheets(); // Cargar automáticamente todas las hojas de esta sucursal
  }

  window.scrollTo({top:0,behavior:'smooth'});
}

// ── PASO 1: Cargar archivos → PASO 2 ─────────────────────────────────────────
function goStep1() {
  hideErr('err-step0');
  if (!state.xmlFile) return showErr('err-step0', 'Selecciona el archivo XML del CFDI.');
  if (!state.pdfFile) return showErr('err-step0', 'Selecciona el archivo PDF de la factura.');

  const sucursalSel = document.getElementById('inp-sucursal');
  if (!sucursalSel || !sucursalSel.value) return showErr('err-step0', 'Selecciona la sucursal destino.');

  const reader = new FileReader();
  reader.onload = async e => {
    const parsed = parseCFDI(e.target.result);
    if (!parsed) return showErr('err-step0', 'El XML no es un CFDI válido o no tiene Timbre Fiscal Digital.');

    // Save sucursal to state just in case
    state.sucursalFolderId = sucursalSel.value;
    
    // ── Check UUID duplication ──
    try {
      const res = await fetch(`/api/gastos/check/${parsed.uuid}`);
      const dbCheck = await res.json();
      if (dbCheck.exists) {
        const proceed = window.confirm(`⚠️ ADVERTENCIA DE DUPLICIDAD\n\nEl sistema detectó que esta factura (UUID: ${parsed.uuid}) ya fue introducida anteriormente en el Control de Gastos.\n\n¿Deseas continuar de todos modos? (Se creará un registro duplicado)`);
        if (!proceed) return;
      }
    } catch (err) {
      console.warn('Error al verificar duplicidad:', err);
    }

    state.cfdi = parsed;
    state.sucursalFolderId = sucursalSel.value; // Store the branch
    renderCFDI();
    
    // Populate manual copy fields
    document.getElementById('copy-uuid').value = parsed.uuid;
    document.getElementById('copy-rfc-e').value = parsed.rfcEmisor;
    document.getElementById('copy-rfc-r').value = parsed.rfcReceptor;

    goTo(1);
    // Auto-fill fields
    if (parsed.nombreEmisor) document.getElementById('inp-proveedor').value = parsed.nombreEmisor;
    if (parsed.nombreEmisor) document.getElementById('inp-proveedor-sheet').value = parsed.nombreEmisor;
    if (parsed.concepto) document.getElementById('inp-concepto').value = parsed.concepto;
  };
  reader.readAsText(state.xmlFile, 'UTF-8');
}

function parseCFDI(xml) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) return null;
  const comp = doc.querySelector('*|Comprobante, Comprobante');
  if (!comp) return null;
  const g = a => comp.getAttribute(a) || '—';
  const emisor   = doc.querySelector('*|Emisor, Emisor');
  const receptor = doc.querySelector('*|Receptor, Receptor');
  const timbre   = doc.querySelector('*|TimbreFiscalDigital, TimbreFiscalDigital');
  const uuid     = timbre ? (timbre.getAttribute('UUID') || '—') : '—';
  if (uuid === '—') return null;
  const tipoMap = {I:'Ingreso',E:'Egreso',T:'Traslado',N:'Nómina',P:'Pago'};

  // Extract concepto from Conceptos
  let conceptoDesc = '';
  const conceptos = doc.querySelectorAll('*|Concepto, Concepto');
  if (conceptos.length > 0) {
    conceptoDesc = conceptos[0].getAttribute('Descripcion') || '';
  }

  return {
    uuid,
    rfcEmisor:    emisor   ? (emisor.getAttribute('Rfc')    || '—') : '—',
    nombreEmisor: emisor   ? (emisor.getAttribute('Nombre') || '—') : '—',
    rfcReceptor:  receptor ? (receptor.getAttribute('Rfc')  || '—') : '—',
    nombreReceptor: receptor ? (receptor.getAttribute('Nombre') || '—') : '—',
    fecha:  g('Fecha'), version: g('Version') || g('version'),
    moneda: g('Moneda'), total: g('Total'), tipo: tipoMap[g('TipoDeComprobante')] || g('TipoDeComprobante'),
    noFactura: g('Folio') || g('Serie') + g('Folio'),
    concepto: conceptoDesc
  };
}

function renderCFDI() {
  const c = state.cfdi;
  document.getElementById('d-uuid').textContent    = c.uuid;
  document.getElementById('d-rfc-e').textContent   = c.rfcEmisor;
  document.getElementById('d-nom-e').textContent   = c.nombreEmisor;
  document.getElementById('d-rfc-r').textContent   = c.rfcReceptor;
  document.getElementById('d-nom-r').textContent   = c.nombreReceptor;
  document.getElementById('d-fecha').textContent   = fmtFecha(c.fecha);
  document.getElementById('d-tipo').textContent    = c.tipo;
  document.getElementById('d-ver').textContent     = c.version;
  document.getElementById('d-moneda').textContent  = c.moneda;
  document.getElementById('d-total').textContent   = fmtMonto(c.total, c.moneda);
  
  updateBookmarklet();
}

function updateBookmarklet() {
  const c = state.cfdi;
  if (!c) return;

  const code = `javascript:(function(){
    const fill = (id, val) => { 
      const el = document.getElementById(id); 
      if(el) { 
        el.value = val; 
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } 
    };
    fill('ctl00_MainContent_TxtUUID', '${c.uuid}');
    fill('ctl00_MainContent_TxtRfcEmisor', '${c.rfcEmisor}');
    fill('ctl00_MainContent_TxtRfcReceptor', '${c.rfcReceptor}');
    console.log('✅ Datos de factura ${c.noFactura} llenados por el Gestor.');
    const cap = document.getElementById('ctl00_MainContent_TxtGenerico');
    if(cap) { cap.focus(); cap.scrollIntoView(); }
  })();`.replace(/\s+/g, ' ');

  const btn = document.getElementById('btn-bookmarklet');
  if (btn) btn.href = code;

  // Also update legacy copy fields
  document.getElementById('copy-uuid').value = c.uuid;
  document.getElementById('copy-rfc-e').value = c.rfcEmisor;
  document.getElementById('copy-rfc-r').value = c.rfcReceptor;
}

function toggleManualData() {
  const el = document.getElementById('manual-data-copy');
  el.style.display = el.style.display === 'none' ? 'block' : 'none';
}

// ── PASO 2: Verificar SAT ─────────────────────────────────────────────────────
async function verificarSAT() {
  hideErr('err-step1');
  setLoading('btn-sat-verify','spin-sat',true);
  document.getElementById('sat-badge').style.display='flex';
  document.getElementById('sat-details').innerHTML='';
  document.getElementById('btn-print-sat').style.display='none';
  document.getElementById('btn-next1').disabled=true;

  try {
    const r = await fetch('/api/sat/verificar', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ uuid:state.cfdi.uuid, rfcEmisor:state.cfdi.rfcEmisor, rfcReceptor:state.cfdi.rfcReceptor, total:state.cfdi.total })
    });
    const data = await r.json();
    if (!data.ok) return showErr('err-step1', data.error);

    const estado = (data.estado||'').toLowerCase();
    const badge = document.getElementById('sat-badge');
    badge.className='badge '+(estado==='vigente'?'vigente':estado==='cancelado'?'cancelado':'warning');
    document.getElementById('sat-icon').textContent  = estado==='vigente'?'✅':estado==='cancelado'?'❌':'⚠️';
    document.getElementById('sat-title').textContent = estado==='vigente'?'CFDI Vigente':estado==='cancelado'?'CFDI Cancelado':'No Encontrado';
    document.getElementById('sat-sub').textContent   = data.codigoEstatus || '';

    document.getElementById('sat-details').innerHTML = [
      {k:'Código de Estatus',v:data.codigoEstatus},{k:'Estado',v:data.estado},
      {k:'Es Cancelable',v:data.esCancelable},{k:'Estatus Cancelación',v:data.estatusCancelacion},{k:'Validez EFOS',v:data.efos}
    ].map(x=>`<div class="rrow"><span class="rk">${x.k}</span><span class="rv">${x.v||'—'}</span></div>`).join('');

    state.satOk = estado==='vigente';
    document.getElementById('btn-print-sat').style.display='inline-flex';
    document.getElementById('btn-next1').disabled=false;
    
    // Auto-trigger print if requested (optional logic)
  } catch(err) {
    showErr('err-step1', 'No se pudo conectar: '+err.message);
    document.getElementById('sat-badge').style.display='none';
  } finally {
    setLoading('btn-sat-verify','spin-sat',false);
  }
}

// SAT server-side printing removed to save resources on older Macs.


function closeCaptcha() {
    const overlay = document.getElementById('captcha-overlay');
    if (overlay) overlay.style.display = 'none';
}

function copiarAlPortapapeles(id) {
  const el = document.getElementById(id);
  el.select();
  el.setSelectionRange(0, 99999);
  navigator.clipboard.writeText(el.value).then(() => {
    const btn = event.target;
    const originalText = btn.textContent;
    btn.textContent = '¡Copiado!';
    btn.classList.add('btn-success');
    setTimeout(() => {
      btn.textContent = originalText;
      btn.classList.remove('btn-success');
    }, 2000);
  });
}

// ── PASO 3: Google Drive ──────────────────────────────────────────────────────
async function subirDrive() {
  hideErr('err-step2');
  const proveedor = document.getElementById('inp-proveedor').value.trim();
  if (!proveedor) return showErr('err-step2', 'Escribe el nombre del proveedor.');
  setLoading('btn-drive-upload','spin-drive',true);

  const fd = new FormData();
  fd.append('xml', state.xmlFile);
  fd.append('pdf', state.pdfFile);
  fd.append('proveedorNombre', proveedor);
  if (state.sucursalFolderId) fd.append('parentFolderId', state.sucursalFolderId);

  try {
    const r = await fetch('/api/drive/upload', { method:'POST', body:fd });
    const data = await r.json();
    if (!data.ok) return showErr('err-step2', data.error);

    document.getElementById('drive-result').style.display='block';
    document.getElementById('drive-sub').textContent = `Carpeta: ${data.carpeta} (${data.archivos.length} archivos subidos)`;
    const link=document.getElementById('drive-link'); link.href=data.folderLink;
    state.driveOk=true;
    document.getElementById('btn-next2').disabled=false;
    
    // Capturar enlace del PDF de factura
    const pdfArchivo = data.archivos ? data.archivos.find(a => a.tipo === 'PDF') : null;
    state.facturaUrl = pdfArchivo ? pdfArchivo.link : null;

    // Auto-registrar inmediatamente el gasto al subir los archivos a Drive (sin sobrescribir concepto editado si ya existía)
    await autoRegistrarGasto(null, null, null, state.facturaUrl, { isAutoXml: true });
  } catch(err) {
    showErr('err-step2','Error: '+err.message);
  } finally {
    setLoading('btn-drive-upload','spin-drive',false);
  }
}

// ── PASO 4: Autotec Buzón ─────────────────────────────────────────────────────
async function subirBuzon() {
  hideErr('err-step3');
  setLoading('btn-buzon','spin-buzon',true);
  const fd = new FormData();
  fd.append('xml', state.xmlFile);
  // Add optional orden de compra
  const ordenCompra = document.getElementById('inp-orden-compra').value.trim();
  if (ordenCompra) fd.append('ordenCompra', ordenCompra);

  try {
    const r = await fetch('/api/autotec/buzon', { method:'POST', body:fd });
    const data = await r.json();
    if (!data.ok) return showErr('err-step3', data.error);
    document.getElementById('buzon-result').style.display='block';
    if (data.screenshot) document.getElementById('buzon-screenshot').src=data.screenshot;
    state.buzonOk=true;
    document.getElementById('btn-next3').disabled=false;
    // Debounce sheet search since we have the provider name now
    buscarSheetPorNombre();
  } catch(err) {
    showErr('err-step3','Error: '+err.message);
  } finally {
    setLoading('btn-buzon','spin-buzon',false);
  }
}

// Pasos eliminados
function buscarCorreo() {}
function imprimirCorreo() {}
function enviarPortal() {}

// ── PASO 7: Contrarecibo Google Sheets ──────────────────────────────────────

// Debounce for provider name search
let sheetSearchTimer = null;
function debounceBuscarSheet() {
  clearTimeout(sheetSearchTimer);
  sheetSearchTimer = setTimeout(buscarSheetPorNombre, 500);
}

async function buscarSheetPorNombre() {
  const nombre = document.getElementById('inp-proveedor-sheet').value.trim();
  const statusEl = document.getElementById('sheet-search-status');
  const sel = document.getElementById('sel-sheet');

  if (!nombre) {
    statusEl.textContent = '';
    loadSheets(); // Si se vacía el buscador, cargar de nuevo todos los proveedores
    return;
  }

  statusEl.textContent = '🔍 Buscando...';
  statusEl.style.color = 'var(--text-muted)';

  const sucursalSel = document.getElementById('inp-sucursal');
  const sucursalName = sucursalSel.options[sucursalSel.selectedIndex].text;
  const prefix = sucursalName.includes('Poniente') ? 'PTE' : 'MATRIZ';
  let queryUrl = `/api/sheets/find?nombre=${encodeURIComponent(nombre)}&prefix=${prefix}`;

  try {
    const r = await fetch(queryUrl);
    const data = await r.json();
    if (!data.ok) {
      statusEl.textContent = '❌ Error: ' + data.error;
      statusEl.style.color = '#fca5a5';
      return;
    }

    // Clear and repopulate dropdown
    sel.innerHTML = '<option value="">— Selecciona la hoja —</option>';
    data.sheets.forEach(s => {
      const o = document.createElement('option');
      o.value = s.id;
      o.textContent = s.name;
      sel.appendChild(o);
    });

    if (data.matched && data.sheets.length > 0) {
      // Auto-select the first match
      sel.value = data.sheets[0].id;
      state.selectedSheetId = data.sheets[0].id;
      statusEl.textContent = `✅ Encontrada: "${data.sheets[0].name}"`;
      statusEl.style.color = '#6ee7b7';
      // Auto-trigger preview
      setTimeout(previewSheet, 100);
    } else if (data.sheets.length > 0) {
      statusEl.textContent = data.mensaje || `⚠️ No se encontró coincidencia exacta. Mostrando ${data.sheets.length} hojas.`;
      statusEl.style.color = '#fde68a';
    } else {
      statusEl.textContent = '❌ No se encontraron hojas de cálculo.';
      statusEl.style.color = '#fca5a5';
    }
  } catch (err) {
    statusEl.textContent = '❌ Error de conexión';
    statusEl.style.color = '#fca5a5';
  }
}

async function loadSheets() {
  try {
    const sucursalSel = document.getElementById('inp-sucursal');
    const sucursalName = sucursalSel.options[sucursalSel.selectedIndex].text;
    const prefix = sucursalName.includes('Poniente') ? 'PTE' : 'MATRIZ';
    
    let queryUrl = `/api/sheets/find?prefix=${prefix}`;
    console.log(`📡 Solicitando hojas para prefijo sucursal: ${prefix}`);
    const r = await fetch(queryUrl);
    const data = await r.json();
    if (!data.ok || !data.sheets) return;
    const sel = document.getElementById('sel-sheet');
    
    // Always refresh the dropdown content
    sel.innerHTML = '<option value="">— Selecciona la hoja —</option>';
    data.sheets.forEach(s => {
      const o = document.createElement('option'); o.value=s.id; o.textContent=s.name; sel.appendChild(o);
    });
  } catch {}
}

function onSheetChange() {
  state.selectedSheetId = document.getElementById('sel-sheet').value;
}

function previewSheet() {
  hideErr('err-step6');
  const sheetId  = document.getElementById('sel-sheet').value;
  const concepto = document.getElementById('inp-concepto').value.trim();
  if (!sheetId)  return showErr('err-step6','Selecciona la hoja de cálculo.');
  if (!concepto) return showErr('err-step6','Escribe el concepto del gasto.');
  if (!state.cfdi) return showErr('err-step6','No hay datos de CFDI cargados.');

  document.getElementById('prev-nofact').textContent  = state.cfdi.noFactura || '—';
  document.getElementById('prev-fecha').textContent   = fmtFecha(state.cfdi.fecha);
  document.getElementById('prev-importe').textContent = fmtMonto(state.cfdi.total, state.cfdi.moneda);
  document.getElementById('prev-concepto').textContent= concepto;
  document.getElementById('sheet-preview').style.display='block';
  document.getElementById('btn-sheets-fill').style.display='inline-flex';
}

async function llenarSheet() {
  hideErr('err-step6');
  const sheetId  = document.getElementById('sel-sheet').value;
  const tabName  = document.getElementById('inp-tab').value.trim() || 'Hoja1';
  const concepto = document.getElementById('inp-concepto').value.trim();
  setLoading('btn-sheets-fill','spin-sheets',true);

  try {
    const r = await fetch('/api/sheets/llenar', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        sheetId, sheetName:tabName,
        noFact:  state.cfdi.noFactura || state.cfdi.uuid,
        fecha:   state.cfdi.fecha,
        importe: state.cfdi.total,
        concepto
      })
    });
    const data = await r.json();
    if (!data.ok) return showErr('err-step6', data.error);

    document.getElementById('sheets-result').style.display='block';
    document.getElementById('sheets-link-wrap').innerHTML=`
      <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top:8px;">
        <a href="${data.pdfDownloadUrl}" download="${data.pdfFilename || 'Contrarecibo.pdf'}" class="btn btn-primary" style="padding:8px 16px; font-size:13px; text-decoration:none; display:inline-flex; align-items:center; gap:6px; background:#eb0a1e; color:#fff; border:none;">
          ⬇️ Descargar Contrarecibo (PDF)
        </a>
        <a href="${data.pdfPreviewUrl}" target="_blank" class="btn btn-outline" style="padding:8px 14px; font-size:13px; text-decoration:none; display:inline-flex; align-items:center; gap:6px; background:#fff; color:#1e293b; border:1px solid #cbd5e1;">
          👁️ Ver PDF
        </a>
        <a href="${data.sheetUrl}" target="_blank" class="btn btn-outline" style="padding:8px 14px; font-size:13px; text-decoration:none; display:inline-flex; align-items:center; gap:6px; background:#fff; color:#2563eb; border:1px solid #bfdbfe;">
          📊 Abrir Google Sheets ↗
        </a>
      </div>
    `;

    // Auto-register as expense (con concepto y categoría definidos por el usuario)
    const categoria = document.getElementById('inp-categoria').value || 'OTROS';
    await autoRegistrarGasto(concepto, categoria, data.sheetUrl, state.facturaUrl, { isAutoXml: false });

    document.getElementById('final-success').style.display='flex';
    document.getElementById('btn-sheets-fill').style.display='none';
  } catch(err) {
    showErr('err-step6','Error: '+err.message);
  } finally {
    setLoading('btn-sheets-fill','spin-sheets',false);
  }
}

// Auto-register expense at the end of the flow
async function autoRegistrarGasto(concepto, categoria, sheetUrl, facturaUrl, opts = {}) {
  if (!state.cfdi) return;
  const c = state.cfdi;
  const fechaFactura = c.fecha ? c.fecha.substring(0, 10) : '';
  const hoy = new Date().toISOString().substring(0, 10);

  const sucursalSel = document.getElementById('inp-sucursal');
  const sucursalName = sucursalSel.options[sucursalSel.selectedIndex].text;

  try {
    await fetch('/api/gastos', {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({
        uuid: c.uuid,
        proveedor: c.nombreEmisor || '—',
        folio: c.noFactura || c.uuid,
        fechaFactura,
        monto: parseFloat(c.total) || 0,
        concepto: concepto || c.concepto || '',
        fechaSolicitud: hoy,
        estatus: 'en_proceso',
        categoria: categoria || 'OTROS',
        sheet_url: sheetUrl || '',
        factura_url: facturaUrl || state.facturaUrl || '',
        sucursal: sucursalName,
        isAutoXml: Boolean(opts.isAutoXml)
      })
    });
    // Si esta factura provino de la Bandeja de Entrada, actualizar su estado en memoria
    if (c.uuid && Array.isArray(window.bandejaEmails)) {
      const targetUuid = String(c.uuid).toUpperCase();
      window.bandejaEmails.forEach(em => {
        (em.facturas || []).forEach(f => {
          if (String(f.uuid || '').toUpperCase() === targetUuid) {
            f.estatus = 'procesado';
            f.origenEstatus = 'gastos_db';
          }
        });
      });
      renderBandeja();
    }
  } catch (err) {
    console.error('Auto-registro gasto error:', err.message);
  }
}

// ── Settings / Google Auth ────────────────────────────────────────────────────
function openSettings() {
  document.getElementById('settings-overlay').classList.add('open');
  checkGoogleAuth();

  // Show tips for Render/Cloud environments
  const isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  const renderNote = document.getElementById('render-note');
  if (renderNote) renderNote.style.display = isLocal ? 'none' : 'block';
}
function closeSettings() { document.getElementById('settings-overlay').classList.remove('open'); }

async function checkGoogleAuth() {
  try {
    const r = await fetch('/api/drive/status');
    const d = await r.json();
    const el = document.getElementById('google-status');
    el.textContent = d.authorized ? '✅ Google autorizado correctamente' : '❌ No autorizado. Haz clic en el botón para conectar.';
    el.style.color = d.authorized ? '#6ee7b7' : '#fca5a5';
    document.getElementById('config-banner').classList.toggle('hidden', d.authorized);
    if (d.authorized) loadSheets();
    return d.authorized;
  } catch {
    return false;
  }
}

async function authGoogle() {
  try {
    const r = await fetch('/api/drive/auth-url');
    const d = await r.json();
    if (d.url) window.open(d.url,'_blank');
    // Poll for auth completion (more aggressive for better UX)
    let checks = 0;
    const interval = setInterval(async () => {
        const authorized = await checkGoogleAuth();
        checks++;
        if (authorized) {
            loadBandeja(true);
        }
        if (authorized || checks > 12) {
            clearInterval(interval);
            if (authorized) loadSheets();
        }
    }, 4000);
  } catch(err) { alert('Error: '+err.message); }
}

async function logoutGoogle() {
  if (!confirm('¿Seguro que quieres cerrar la sesión de Google?')) return;
  try {
    const r = await fetch('/api/drive/logout', { method: 'POST' });
    const d = await r.json();
    alert(d.message);
    await checkGoogleAuth();
  } catch(err) { alert('Error: ' + err.message); }
}

function resetFlow() {
  // Clear state
  state.xmlFile = null;
  state.pdfFile = null;
  state.cfdi = null;
  state.satOk = false;
  state.driveOk = false;

  // Clear inputs
  document.getElementById('inp-xml').value = '';
  document.getElementById('inp-pdf').value = '';
  document.getElementById('name-xml').textContent = '—';
  document.getElementById('name-pdf').textContent = '—';
  document.getElementById('tag-xml').classList.remove('show');
  document.getElementById('tag-pdf').classList.remove('show');
  
  // Clear results
  document.getElementById('sat-badge').style.display = 'none';
  document.getElementById('drive-result').style.display = 'none';
  const flowBuzonRes = document.getElementById('flow-buzon-result');
  if (flowBuzonRes) flowBuzonRes.style.display = 'none';
  document.getElementById('sheet-preview').style.display = 'none';
  document.getElementById('sheets-result').style.display = 'none';
  document.getElementById('final-success').style.display = 'none';
  document.getElementById('btn-sheets-fill').style.display = 'none';

  // Clear sheet selection so it reloads correctly next time
  const sel = document.getElementById('sel-sheet');
  if (sel) sel.innerHTML = '<option value="">— Selecciona la hoja —</option>';
  
  // Back to start
  goTo(0);
}

// ── Formatting ────────────────────────────────────────────────────────────────
function fmtFecha(f) {
  if (!f||f==='—') return '—';
  try { return new Date(f).toLocaleString('es-MX',{year:'numeric',month:'long',day:'numeric',hour:'2-digit',minute:'2-digit'}); } catch { return f; }
}
function fmtShortDate(f) {
  if (!f||f==='—') return '—';
  try { return new Date(f+'T00:00:00').toLocaleDateString('es-MX',{year:'numeric',month:'short',day:'numeric'}); } catch { return f; }
}
function fmtMonto(t,m) {
  if (!t||t==='—') return '—';
  const n=parseFloat(t); if(isNaN(n)) return t;
  const c=(m&&m!=='—'&&String(m).toUpperCase()!=='XXX')?m:'MXN';
  try { return new Intl.NumberFormat('es-MX',{style:'currency',currency:c}).format(n); } catch { return '$'+n.toFixed(2)+' '+c; }
}

// ── Cierre automático de sesión por inactividad (30 min) para protección de datos ──
(function setupGestorInactivityGuard() {
  const INACTIVITY_LIMIT_MS = 30 * 60 * 1000;
  let idleTimer = null;
  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(async () => {
      try {
        await fetch('/api/auth/logout', { method: 'POST' });
      } catch (e) {}
      window.location.href = '/login.html';
    }, INACTIVITY_LIMIT_MS);
  }
  ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll'].forEach(evt => {
    window.addEventListener(evt, resetIdleTimer, { passive: true });
  });
  resetIdleTimer();
})();
function fmtMes(mes) {
  if (!mes) return 'Todos';
  const [y, m] = mes.split('-');
  const meses = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
  return `${meses[parseInt(m)-1]} ${y}`;
}

// ── Reset ─────────────────────────────────────────────────────────────────────
function resetAll() {
  Object.assign(state,{xmlFile:null,pdfFile:null,cfdi:null,satOk:false,driveOk:false,buzonOk:false,mailSubject:null,mailOk:false,portalOk:false,selectedSheetId:null});
  document.getElementById('tag-xml').classList.remove('show');
  document.getElementById('tag-pdf').classList.remove('show');
  ['drive-result','buzon-result','mail-result','portal-result','sheets-result','sheet-preview','final-success'].forEach(id=>{ const e=document.getElementById(id); if(e) e.style.display='none'; });
  document.getElementById('sat-badge').style.display='none';
  document.getElementById('inp-proveedor-sheet').value='';
  document.getElementById('sheet-search-status').textContent='';
  document.getElementById('inp-orden-compra').value='';
  goTo(0);
}

// ══════════════════════════════════════════════════════════════════════════════
// CONTROL DE GASTOS
// ══════════════════════════════════════════════════════════════════════════════

function updateSummaryCards(data) {
  if (!data || !data.resumen || !data.gastos) return;

  // 1. Actualizar totales generales
  document.getElementById('gs-count').textContent = data.resumen.count;
  document.getElementById('gs-total').textContent = fmtMonto(String(data.resumen.total), 'MXN');
  document.getElementById('gs-proceso').textContent = data.resumen.enProceso;
  document.getElementById('gs-pagados').textContent = data.resumen.pagados;

  // 2. Calcular montos divididos para Oriente (Chiapas) y Poniente
  let totalOriente = 0;
  let totalPoniente = 0;
  let countOriente = 0;
  let countPoniente = 0;
  let procesoOriente = 0;
  let procesoPoniente = 0;
  let pagadoOriente = 0;
  let pagadoPoniente = 0;

  data.gastos.forEach(g => {
    const rawSuc = g.sucursal || (g.categoria === 'TOYOTA PONIENTE' ? 'Toyota Farrera Poniente' : 'Toyota Chiapas');
    const isPoniente = rawSuc.includes('Poniente');
    const monto = g.monto || 0;
    
    if (isPoniente) {
      totalPoniente += monto;
      countPoniente++;
      if (g.estatus === 'en_proceso') procesoPoniente++;
      if (g.estatus === 'pagado') pagadoPoniente++;
    } else {
      totalOriente += monto;
      countOriente++;
      if (g.estatus === 'en_proceso') procesoOriente++;
      if (g.estatus === 'pagado') pagadoOriente++;
    }
  });

  // 3. Escribir texto de desglose en el pie de las tarjetas
  const elCountSplit = document.getElementById('gs-count-split');
  const elTotalSplit = document.getElementById('gs-total-split');
  const elProcesoSplit = document.getElementById('gs-proceso-split');
  const elPagadosSplit = document.getElementById('gs-pagados-split');

  if (elCountSplit) elCountSplit.textContent = `Oriente: ${countOriente} | Poniente: ${countPoniente}`;
  if (elTotalSplit) elTotalSplit.textContent = `Oriente: ${fmtMonto(String(totalOriente), 'MXN')} | Poniente: ${fmtMonto(String(totalPoniente), 'MXN')}`;
  if (elProcesoSplit) elProcesoSplit.textContent = `Oriente: ${procesoOriente} | Poniente: ${procesoPoniente}`;
  if (elPagadosSplit) elPagadosSplit.textContent = `Oriente: ${pagadoOriente} | Poniente: ${pagadoPoniente}`;
}

async function loadGastos() {
  const mes = document.getElementById('filter-mes').value;
  const anio = document.getElementById('filter-anio').value;
  const prov = document.getElementById('filter-proveedor')?.value || '';
  const est = document.getElementById('filter-estatus').value;
  const desde = document.getElementById('filter-desde').value;
  const hasta = document.getElementById('filter-hasta').value;

  // Multi-select categories
  const selectedCats = [];
  const cbs = document.querySelectorAll('#cat-checklist input[type="checkbox"]:checked');
  cbs.forEach(cb => selectedCats.push(cb.value));
  const cat = selectedCats.join('|');

  const suc = document.getElementById('filter-sucursal')?.value || '';
  let url = '/api/gastos?';
  if (mes) url += `mes=${encodeURIComponent(mes)}&`;
  if (anio) url += `anio=${encodeURIComponent(anio)}&`;
  if (cat) url += `categoria=${encodeURIComponent(cat)}&`;
  if (prov) url += `proveedor=${encodeURIComponent(prov.trim())}&`;
  if (est) url += `estatus=${encodeURIComponent(est)}&`;
  if (desde) url += `desde=${encodeURIComponent(desde)}&`;
  if (hasta) url += `hasta=${encodeURIComponent(hasta)}&`;
  if (suc) url += `sucursal=${encodeURIComponent(suc)}&`;

  try {
    const r = await fetch(url);
    const data = await r.json();
    
    const tbody = document.getElementById('gastos-tbody');
    const empty = document.getElementById('gastos-empty');
    const tableContainer = document.getElementById('gastos-table-container');

    gastosCache = (data.ok && data.gastos) ? data.gastos : [];

    if (!data.ok || !data.gastos || data.gastos.length === 0) {
      tbody.innerHTML = '';
      if (empty) empty.style.display = 'block';
      if (tableContainer) tableContainer.style.display = 'none';
      
      updateSummaryCards(data);
      loadStats();
      return;
    }

    if (empty) empty.style.display = 'none';
    if (tableContainer) tableContainer.style.display = 'block';

    updateSummaryCards(data);

    tbody.innerHTML = data.gastos.map(g => {
      const rawSuc = g.sucursal || (g.categoria === 'TOYOTA PONIENTE' ? 'Toyota Farrera Poniente' : 'Toyota Chiapas');
      const cleanSuc = rawSuc.includes('Poniente') ? 'Poniente' : 'Chiapas';
      
      return `
        <tr>
          <td class="prov-cell">${escHtml(g.proveedor)}</td>
          <td>${escHtml(g.folio)}</td>
          <td style="white-space:nowrap;">${fmtShortDate(g.fecha_factura)}</td>
          <td class="monto-cell" style="font-weight:600;color:var(--primary);">${fmtMonto(String(g.monto), 'MXN')}</td>
          <td class="pago-cell" ondragover="event.preventDefault(); this.classList.add('drag-over')" ondragleave="this.classList.remove('drag-over')" ondrop="handlePagoDrop(event, '${g.id}')">
            <div class="pago-cell-content">
              ${g.comprobante_pago_url ? 
                `<div class="pago-link-wrap">
                  <a href="/api/gastos/${g.id}/download-comprobante" target="_blank" title="Descargar Comprobante" style="font-size:18px;text-decoration:none;">📄</a>
                  <button class="pago-delete-btn" onclick="borrarComprobante('${g.id}')" title="Eliminar Comprobante">×</button>
                </div>` : 
                `<span class="pago-placeholder" onclick="triggerUploadPago('${g.id}')" style="opacity:0.3;cursor:pointer;" title="Clic para subir o arrastra el PDF aquí">＋</span>`
              }
            </div>
          </td>
          <td class="concepto-cell">${escHtml(g.concepto)}</td>
          <td style="white-space:nowrap;">${fmtShortDate(g.fecha_solicitud)}</td>
          <td style="text-align:center;">
            ${g.sheet_url ? `<a href="${g.sheet_url}" target="_blank" title="Ver Contrarecibo" style="font-size:16px;text-decoration:none;">📊</a>` : '—'}
          </td>
          <td class="factura-cell" style="text-align:center;" ondragover="event.preventDefault(); this.classList.add('drag-over')" ondragleave="this.classList.remove('drag-over')" ondrop="handleFacturaDrop(event, '${g.id}')">
            <div class="factura-cell-content">
              ${g.factura_url ? 
                `<div class="pago-link-wrap">
                  <a href="/api/gastos/${g.id}/download-factura" target="_blank" title="Ver Factura (PDF)" style="font-size:18px;text-decoration:none;">🧾</a>
                  <button class="pago-delete-btn" onclick="borrarFactura('${g.id}')" title="Eliminar Factura">×</button>
                </div>` : 
                `<span class="pago-placeholder" onclick="triggerUploadFactura('${g.id}')" style="opacity:0.3;cursor:pointer;" title="Clic para subir o arrastra el PDF de la factura">＋</span>`
              }
            </div>
          </td>
          <td>
            <span class="estatus-tag ${g.estatus}" onclick="toggleEstatus('${g.id}','${g.estatus}')" style="cursor:pointer" title="Hacer clic para cambiar estado">
              <span class="estatus-dot"></span>
              ${g.estatus === 'en_proceso' ? 'En proceso' : 'Pagado'}
            </span>
          </td>
          <td>
            <span class="suc-tag" style="background:#1e293b; color:#cbd5e1; padding:4px 8px; border-radius:6px; font-size:11px; font-weight:600; text-transform:uppercase;">
              ${escHtml(cleanSuc)}
            </span>
          </td>
          <td><span class="cat-tag">${escHtml(g.categoria || '')}</span></td>
          <td>
            <div class="tbl-action">
              <button class="tbl-btn edit" onclick="editGasto('${g.id}')" title="Editar">✏️</button>
              <button class="tbl-btn" onclick="deleteGasto('${g.id}')" title="Eliminar" style="color:#fca5a5">🗑️</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    loadStats(); // Update charts too

  } catch (err) {
    console.error('Error loading gastos:', err);
  }
}

// ── Manejo de Comprobante de Pago (Drag & Drop) ──
async function handlePagoDrop(e, id) {
  e.preventDefault();
  const cell = e.currentTarget;
  cell.classList.remove('drag-over');

  const file = e.dataTransfer.files[0];
  if (!file) return;

  if (file.type !== 'application/pdf') {
    alert('Por favor, sube solo archivos PDF.');
    return;
  }

  // Visual feedback
  const content = cell.querySelector('.pago-cell-content');
  const oldHtml = content.innerHTML;
  content.innerHTML = '<span class="spin-small"></span>';

  try {
    await uploadComprobante(id, file);
  } catch (err) {
    alert('Error al subir: ' + err.message);
    content.innerHTML = oldHtml;
  }
}

async function uploadComprobante(id, file) {
  const fd = new FormData();
  fd.append('file', file);

  const r = await fetch(`/api/gastos/${id}/upload-pago`, {
    method: 'POST',
    body: fd
  });
  const data = await r.json();
  if (!data.ok) throw new Error(data.error);

  // Success: reload table to show the icon and update status to 'pagado'
  loadGastos();
}

async function borrarComprobante(id) {
  if (!confirm('¿Estás seguro de que deseas eliminar este comprobante?')) return;
  try {
    const r = await fetch(`/api/gastos/${id}/pago`, { method: 'DELETE' });
    const data = await r.json();
    if (!data.ok) throw new Error(data.error);
    loadGastos();
  } catch (err) {
    alert('Error al eliminar: ' + err.message);
  }
}

function triggerUploadPago(id) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/pdf';
  input.onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      await uploadComprobante(id, file);
    } catch (err) {
      alert('Error al subir comprobante: ' + err.message);
    }
  };
  input.click();
}

// ── Manejo de Factura (PDF) ──
function triggerUploadFactura(id) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/pdf';
  input.onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      await uploadFactura(id, file);
    } catch (err) {
      alert('Error al subir factura: ' + err.message);
    }
  };
  input.click();
}

async function handleFacturaDrop(e, id) {
  e.preventDefault();
  const cell = e.currentTarget;
  cell.classList.remove('drag-over');

  const file = e.dataTransfer.files[0];
  if (!file) return;

  if (file.type !== 'application/pdf') {
    alert('Por favor, sube solo archivos PDF.');
    return;
  }

  const content = cell.querySelector('.factura-cell-content');
  const oldHtml = content ? content.innerHTML : '';
  if (content) content.innerHTML = '<span class="spin-small"></span>';

  try {
    await uploadFactura(id, file);
  } catch (err) {
    alert('Error al subir factura: ' + err.message);
    if (content) content.innerHTML = oldHtml;
  }
}

async function uploadFactura(id, file) {
  const fd = new FormData();
  fd.append('file', file);

  const r = await fetch(`/api/gastos/${id}/upload-factura`, {
    method: 'POST',
    body: fd
  });
  const data = await r.json();
  if (!data.ok) throw new Error(data.error);

  loadGastos();
}

async function borrarFactura(id) {
  if (!confirm('¿Estás seguro de que deseas eliminar el enlace a esta factura?')) return;
  try {
    const r = await fetch(`/api/gastos/${id}/factura`, { method: 'DELETE' });
    const data = await r.json();
    if (!data.ok) throw new Error(data.error);
    loadGastos();
  } catch (err) {
    alert('Error al eliminar factura: ' + err.message);
  }
}

// ── Memo de Comprobantes Pendientes ──
function abrirMemoPendientes() {
  const pendientes = (gastosCache || []).filter(g => g.estatus !== 'pagado' || !g.comprobante_pago_url);

  if (pendientes.length === 0) {
    alert('✅ ¡Excelente! No hay comprobantes de pago pendientes con los filtros actualmente seleccionados.');
    return;
  }

  // Contexto de los filtros para el subtítulo
  const mesEl = document.getElementById('filter-mes');
  const anioEl = document.getElementById('filter-anio');
  const sucEl = document.getElementById('filter-sucursal');
  const mesNombre = (mesEl && mesEl.options[mesEl.selectedIndex]) ? mesEl.options[mesEl.selectedIndex].text : '';
  const anioVal = anioEl ? anioEl.value : '';
  const sucVal = (sucEl && sucEl.options[sucEl.selectedIndex]) ? sucEl.options[sucEl.selectedIndex].text : 'Todas';

  let sub = `${pendientes.length} pago(s) pendiente(s)`;
  if (mesNombre && mesNombre !== 'Todos los meses') sub += ` • Mes: ${mesNombre}`;
  if (anioVal) sub += ` ${anioVal}`;
  if (sucVal && sucVal !== 'Todas') sub += ` • Sucursal: ${sucVal}`;
  const subEl = document.getElementById('memo-subtitle');
  if (subEl) subEl.textContent = sub;

  // Calcular total
  let totalMonto = 0;

  // Construir cuerpo del memo según lo solicitado exactamente
  let cuerpo = `Buen día, ¿me pueden apoyar con los comprobantes de pago faltantes?\n\n`;
  cuerpo += `Detalle de pagos pendientes:\n`;
  cuerpo += `──────────────────────────────────────────────────\n\n`;

  pendientes.forEach((g, idx) => {
    const montoNum = parseFloat(g.monto) || 0;
    totalMonto += montoNum;
    const fechaSol = g.fecha_solicitud ? fmtShortDate(g.fecha_solicitud) : (g.fecha_factura ? fmtShortDate(g.fecha_factura) : '—');
    const montoFmt = fmtMonto(String(g.monto), 'MXN');

    cuerpo += `${idx + 1}. Proveedor: ${g.proveedor || '—'}\n`;
    cuerpo += `   • Folio: ${g.folio || '—'}\n`;
    cuerpo += `   • Fecha de Solicitud: ${fechaSol}\n`;
    cuerpo += `   • Monto: ${montoFmt}\n`;
    cuerpo += `   • Concepto: ${g.concepto || '—'}\n\n`;
  });

  cuerpo += `──────────────────────────────────────────────────\n`;
  cuerpo += `Total de pagos pendientes: ${pendientes.length}\n`;
  cuerpo += `Monto total acumulado: ${fmtMonto(String(totalMonto), 'MXN')}\n\n`;
  cuerpo += `Quedo atento. Muchas gracias.`;

  const ta = document.getElementById('memo-cuerpo');
  if (ta) ta.value = cuerpo;

  // Asunto
  let asunto = `Solicitud de Comprobantes de Pago Faltantes`;
  if (mesNombre && mesNombre !== 'Todos los meses') asunto += ` - ${mesNombre} ${anioVal}`;
  if (sucVal && sucVal !== 'Todas') asunto += ` (${sucVal})`;
  const asEl = document.getElementById('memo-asunto');
  if (asEl) asEl.value = asunto;

  const overlay = document.getElementById('memo-pendientes-overlay');
  if (overlay) overlay.classList.add('open');
}

function cerrarMemoPendientes() {
  const overlay = document.getElementById('memo-pendientes-overlay');
  if (overlay) overlay.classList.remove('open');
}

function enviarMemoMailto() {
  const dest = document.getElementById('memo-destinatario')?.value.trim() || '';
  const asunto = document.getElementById('memo-asunto')?.value.trim() || 'Solicitud de Comprobantes de Pago Faltantes';
  const cuerpo = document.getElementById('memo-cuerpo')?.value || '';

  const mailtoUrl = `mailto:${encodeURIComponent(dest)}?subject=${encodeURIComponent(asunto)}&body=${encodeURIComponent(cuerpo)}`;
  window.open(mailtoUrl, '_blank');
}

async function copiarMemoAlPortapapeles() {
  const cuerpo = document.getElementById('memo-cuerpo')?.value || '';
  const lbl = document.getElementById('lbl-copiar-memo');
  try {
    await navigator.clipboard.writeText(cuerpo);
    if (lbl) {
      const orig = lbl.textContent;
      lbl.textContent = '¡Copiado!';
      setTimeout(() => { lbl.textContent = orig; }, 2000);
    }
  } catch (err) {
    const ta = document.getElementById('memo-cuerpo');
    if (ta) {
      ta.select();
      document.execCommand('copy');
      if (lbl) {
        const orig = lbl.textContent;
        lbl.textContent = '¡Copiado!';
        setTimeout(() => { lbl.textContent = orig; }, 2000);
      }
    }
  }
}

let chartDist = null;

function renderCharts(stats, rango) {
  const canvasDist = document.getElementById('chart-dist');
  if (!canvasDist) return;
  const ctxDist = canvasDist.getContext('2d');

  if (chartDist) chartDist.destroy();

  const textColor = '#1e293b';
  const gridColor = 'rgba(226, 232, 240, 0.8)';
  
  // High-Contrast Toyota Branding Palette
  const palette = ['#eb0a1e', '#1e293b', '#64748b', '#94a3b8', '#cbd5e1', '#000000'];

  const catData = stats.byCategory || [];

  chartDist = new Chart(ctxDist, {
    type: 'bar',
    data: {
      labels: catData.map(c => c.categoria),
      datasets: [{
        label: 'Monto Total',
        data: catData.map(c => c.total),
        backgroundColor: palette,
        borderRadius: 4,
        barThickness: 24,
        maxBarThickness: 32
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      layout: {
        padding: { left: 10, right: 30, top: 0, bottom: 0 }
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: true,
          mode: 'index',
          intersect: false,
          backgroundColor: '#1e293b',
          titleFont: { size: 13, weight: 'bold' },
          bodyFont: { size: 13 },
          padding: 12,
          cornerRadius: 8,
          callbacks: {
            label: (ctx) => ' ' + new Intl.NumberFormat('es-MX', {style:'currency', currency:'MXN'}).format(ctx.raw)
          }
        },
        datalabels: { display: false }
      },
      interaction: {
        mode: 'nearest',
        axis: 'y',
        intersect: false
      },
      scales: {
        x: { 
          grid: { color: gridColor, drawBorder: false }, 
          ticks: { 
            color: '#64748b', 
            font: { size: 10 },
            callback: (v) => '$' + v.toLocaleString()
          } 
        },
        y: { 
          grid: { display: false }, 
          ticks: { 
            color: '#1e293b', 
            font: { size: 11, weight: '600' },
            callback: function(value) {
              const label = this.getLabelForValue(value);
              return label.length > 25 ? label.substring(0, 22) + '...' : label;
            }
          } 
        }
      }
    }
  });
}

function escHtml(str) {
  if (!str) return '';
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

async function toggleEstatus(id, current) {
  // One-click to 'pagado' if it's currently 'en_proceso'
  const newEstatus = current === 'en_proceso' ? 'pagado' : 'en_proceso';
  try {
    await fetch(`/api/gastos/${id}/estatus`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ estatus: newEstatus })
    });
    loadGastos();
  } catch (err) {
    console.error('Toggle estatus error:', err);
    alert('Error al cambiar estatus');
  }
}

async function deleteGasto(id) {
  if (!confirm('¿Eliminar este gasto?')) return;
  try {
    await fetch(`/api/gastos/${id}`, { method: 'DELETE' });
    loadGastos();
  } catch (err) {
    console.error('Delete error:', err);
  }
}

// Store gastos data for editing
let gastosCache = [];

async function editGasto(id) {
  try {
    const r = await fetch('/api/gastos?');
    const data = await r.json();
    const gasto = data.gastos.find(g => g.id === id);
    if (!gasto) return;

    document.getElementById('gasto-edit-id').value = id;
    document.getElementById('gasto-form-title').textContent = '✏️ Editar Gasto';
    document.getElementById('gf-proveedor').value = gasto.proveedor || '';
    document.getElementById('gf-folio').value = gasto.folio || '';
    document.getElementById('gf-fecha-factura').value = gasto.fecha_factura || '';
    document.getElementById('gf-monto').value = gasto.monto || '';
    document.getElementById('gf-concepto').value = gasto.concepto || '';
    document.getElementById('gf-fecha-solicitud').value = gasto.fecha_solicitud || '';
    document.getElementById('gf-estatus').value = gasto.estatus || 'en_proceso';
    document.getElementById('gf-categoria').value = gasto.categoria || '';
    document.getElementById('gf-sheet-url').value = gasto.sheet_url || '';
    document.getElementById('gf-factura-url').value = gasto.factura_url || '';
    
    const defSuc = gasto.sucursal || (gasto.categoria === 'TOYOTA PONIENTE' ? 'Toyota Farrera Poniente' : 'Toyota Chiapas');
    document.getElementById('gf-sucursal').value = defSuc;

    applyRoleRestrictions();

    document.getElementById('gastos-form-overlay').classList.add('open');
  } catch (err) {
    console.error('Edit gasto error:', err);
  }
}

function openGastoForm() {
  document.getElementById('gasto-edit-id').value = '';
  document.getElementById('gasto-form-title').textContent = '➕ Nuevo Gasto';
  document.getElementById('gf-proveedor').value = '';
  document.getElementById('gf-folio').value = '';
  document.getElementById('gf-fecha-factura').value = '';
  document.getElementById('gf-monto').value = '';
  document.getElementById('gf-concepto').value = '';
  document.getElementById('gf-fecha-solicitud').value = new Date().toISOString().substring(0, 10);
  document.getElementById('gf-estatus').value = 'en_proceso';
  document.getElementById('gf-categoria').value = '';
  document.getElementById('gf-sheet-url').value = '';
  document.getElementById('gf-factura-url').value = '';
  document.getElementById('gf-sucursal').value = 'Toyota Chiapas';
  
  applyRoleRestrictions();

  hideErr('err-gasto-form');
  document.getElementById('gastos-form-overlay').classList.add('open');
}

function closeGastoForm() {
  document.getElementById('gastos-form-overlay').classList.remove('open');
}

async function saveGasto() {
  hideErr('err-gasto-form');
  const editId = document.getElementById('gasto-edit-id').value;
  const proveedor = document.getElementById('gf-proveedor').value.trim();
  const folio = document.getElementById('gf-folio').value.trim();

  if (!proveedor) return showErr('err-gasto-form', 'El nombre del proveedor es requerido.');
  if (!folio) return showErr('err-gasto-form', 'El folio es requerido.');

  const body = {
    proveedor,
    folio,
    fechaFactura: document.getElementById('gf-fecha-factura').value,
    monto: parseFloat(document.getElementById('gf-monto').value) || 0,
    concepto: document.getElementById('gf-concepto').value.trim(),
    fechaSolicitud: document.getElementById('gf-fecha-solicitud').value,
    estatus: document.getElementById('gf-estatus').value,
    categoria: document.getElementById('gf-categoria').value,
    sheet_url: document.getElementById('gf-sheet-url').value.trim(),
    factura_url: document.getElementById('gf-factura-url').value.trim(),
    sucursal: document.getElementById('gf-sucursal').value
  };

  setLoading('btn-save-gasto','spin-gasto',true);

  try {
    const url = editId ? `/api/gastos/${editId}` : '/api/gastos';
    const method = editId ? 'PUT' : 'POST';
    const r = await fetch(url, { method, headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
    const data = await r.json();
    if (!data.ok) return showErr('err-gasto-form', data.error);

    closeGastoForm();
    loadGastos();
  } catch (err) {
    showErr('err-gasto-form', 'Error: ' + err.message);
  } finally {
    setLoading('btn-save-gasto','spin-gasto',false);
  }
}

async function loadStats() {
  const rango = document.getElementById('filter-rango')?.value || '30';
  const mes = document.getElementById('filter-mes')?.value || '';
  const anio = document.getElementById('filter-anio')?.value || '';
  const prov = document.getElementById('filter-proveedor')?.value || '';
  const desde = document.getElementById('filter-desde')?.value || '';
  const hasta = document.getElementById('filter-hasta')?.value || '';
  
  // Multi-select categories
  const selectedCats = [];
  const cbs = document.querySelectorAll('#cat-checklist input[type="checkbox"]:checked');
  cbs.forEach(cb => selectedCats.push(cb.value));
  const cat = selectedCats.join('|');

  const suc = document.getElementById('filter-sucursal')?.value || '';
  try {
    const r = await fetch(`/api/gastos/stats?rango=${rango}&mes=${mes}&anio=${anio}&desde=${desde}&hasta=${hasta}&categoria=${cat}&proveedor=${encodeURIComponent(prov.trim())}&sucursal=${encodeURIComponent(suc)}`);
    const data = await r.json();
    if (data.ok) renderCharts(data.stats, rango);
  } catch(e) { 
    console.error('Stats error:', e); 
  }
}

let debounceTimer = null;
function debounceLoad() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    loadGastos();
    loadStats();
  }, 400);
}

async function loadProveedores() {
  try {
    const r = await fetch('/api/gastos/proveedores');
    const data = await r.json();
    if (!data.ok) return;
    
    const dl = document.getElementById('list-proveedores');
    if (!dl) return;
    dl.innerHTML = '';
    data.proveedores.forEach(p => {
      const o = document.createElement('option');
      o.value = p;
      dl.appendChild(o);
    });
  } catch (err) {
    console.error('Error cargando proveedores:', err);
  }
}

// ── Multi-select Helpers ──────────────────────────────────────────────────────
function toggleCatDropdown(e) {
  e.stopPropagation();
  document.getElementById('cat-dropdown').classList.toggle('open');
}

window.addEventListener('click', () => {
  document.getElementById('cat-dropdown').classList.remove('open');
});

function handleCatChange(cb) {
  const allCb = document.getElementById('cat-all');
  const checklist = document.querySelectorAll('#cat-checklist input[type="checkbox"]');
  const trigger = document.getElementById('cat-trigger');

  if (cb.id === 'cat-all') {
    if (cb.checked) {
      checklist.forEach(c => c.checked = false);
    }
  } else {
    if (cb.checked) {
      allCb.checked = false;
    }
  }

  // Update Trigger Text
  const checked = document.querySelectorAll('#cat-checklist input[type="checkbox"]:checked');
  if (allCb.checked || checked.length === 0) {
    if (checked.length === 0) allCb.checked = true;
    trigger.textContent = 'Todas';
  } else if (checked.length === 1) {
    trigger.textContent = checked[0].value;
  } else {
    trigger.textContent = `Varios (${checked.length})`;
  }

  loadGastos();
  loadStats();
}

function selectOnlyAll() {
  const allCb = document.getElementById('cat-all');
  if (!allCb.checked) {
    allCb.checked = true;
    handleCatChange(allCb);
  }
}


function populateCategorias() {
  // Filter Checklist
  const checklist = document.getElementById('cat-checklist');
  if (checklist) {
    checklist.innerHTML = '';
    CATEGORIAS.forEach((c, idx) => {
      const id = `cat-item-${idx}`;
      const div = document.createElement('div');
      div.className = 'multi-option';
      div.innerHTML = `
        <input type="checkbox" id="${id}" value="${c}" onchange="handleCatChange(this)">
        <label for="${id}">${c}</label>
      `;
      checklist.appendChild(div);
    });
  }

  // Form dropdown (keep as single select)
  const formCat = document.getElementById('gf-categoria');
  if (formCat) {
    formCat.innerHTML = '<option value="">— Selecciona —</option>';
    CATEGORIAS.forEach(c => {
      const o = document.createElement('option');
      o.value = c; o.textContent = c;
      formCat.appendChild(o);
    });
  }
}

// ── Authentication & Role Restrictions ────────────────────────────────────────
let userRole = 'admin';
let userEmp = '';
let initialViewResolved = false;

async function checkUserRole() {
  try {
    const r = await fetch('/api/auth/me', { cache: 'no-store' });
    if (r.status === 401) {
      window.location.href = '/login.html';
      return;
    }
    const data = await r.json();
    if (data.ok) {
      const prevRole = userRole;
      userRole = data.role;
      userEmp = String(data.user?.employeeNumber || '').trim();
      const fullName = data.user?.fullName || '';
      const roleLabel = userRole === 'admin' ? 'Admin (Ambas Sucursales)' : (userRole === 'poniente' ? 'Poniente' : 'Oriente');
      const icon = userRole === 'admin' ? '👤' : '📍';
      
      const tag = document.getElementById('user-display-tag');
      if (tag) {
        tag.style.display = 'inline-block';
        tag.textContent = fullName ? `${icon} ${fullName} · ${roleLabel}` : `${icon} ${roleLabel}`;
      }

      // Mostrar la pestaña Bandeja de Entrada y Bandeja de Comprobantes ÚNICAMENTE al trabajador 9997
      const tabBandeja = document.getElementById('tab-bandeja');
      const tabComprobantes = document.getElementById('tab-comprobantes');
      const is9997 = userEmp === '9997';
      if (tabBandeja) {
        tabBandeja.style.display = is9997 ? '' : 'none';
      }
      if (tabComprobantes) {
        tabComprobantes.style.display = is9997 ? '' : 'none';
      }

      if (!initialViewResolved) {
        initialViewResolved = true;
        if (is9997) {
          switchMainView('bandeja');
        } else {
          switchMainView('facturas');
        }
      } else if (!is9997) {
        const viewBandeja = document.getElementById('view-bandeja');
        if (viewBandeja && viewBandeja.classList.contains('active')) {
          switchMainView('facturas');
        }
      }
      
      applyRoleRestrictions();
      if (prevRole !== userRole) {
        if (is9997) renderBandeja();
        loadGastos();
      }
    }
  } catch (err) {
    console.error('Error checking user role:', err);
  }
}

// Revalidar permisos en tiempo real al volver a la pestaña y cada 25s
window.addEventListener('focus', () => checkUserRole());
setInterval(() => checkUserRole(), 25000);

function applyRoleRestrictions() {
  const filterSuc = document.getElementById('filter-sucursal');
  const gfSuc = document.getElementById('gf-sucursal');
  const inpSuc = document.getElementById('inp-sucursal');
  const bandejaSuc = document.getElementById('bandeja-sucursal');
  
  const fieldFilter = document.getElementById('field-filter-sucursal');
  const fieldGf = document.getElementById('field-gf-sucursal');
  const fieldInp = document.getElementById('field-inp-sucursal');
  const fieldBandejaSuc = document.getElementById('field-bandeja-sucursal');

  if (userRole === 'poniente') {
    if (filterSuc) filterSuc.value = 'Toyota Farrera Poniente';
    if (fieldFilter) fieldFilter.style.display = 'none';
    if (bandejaSuc) bandejaSuc.value = 'Toyota Farrera Poniente';
    if (fieldBandejaSuc) fieldBandejaSuc.style.display = 'none';

    if (gfSuc) {
      gfSuc.value = 'Toyota Farrera Poniente';
      gfSuc.disabled = true;
    }
    if (fieldGf) fieldGf.style.display = 'none';

    if (inpSuc) {
      inpSuc.value = '1HNbEOOw5sm37AfFZ1JSgKtKcAL-qqpjN';
      inpSuc.disabled = true;
    }
    if (fieldInp) fieldInp.style.display = 'none';

  } else if (userRole === 'oriente') {
    if (filterSuc) filterSuc.value = 'Toyota Chiapas';
    if (fieldFilter) fieldFilter.style.display = 'none';
    if (bandejaSuc) bandejaSuc.value = 'Toyota Chiapas';
    if (fieldBandejaSuc) fieldBandejaSuc.style.display = 'none';

    if (gfSuc) {
      gfSuc.value = 'Toyota Chiapas';
      gfSuc.disabled = true;
    }
    if (fieldGf) fieldGf.style.display = 'none';

    if (inpSuc) {
      inpSuc.value = '1t-dylPS1zV54AJE2eGozKJDR4RqUtNO7';
      inpSuc.disabled = true;
    }
    if (fieldInp) fieldInp.style.display = 'none';
  } else {
    if (fieldFilter) fieldFilter.style.display = '';
    if (fieldBandejaSuc) fieldBandejaSuc.style.display = '';
    if (gfSuc) gfSuc.disabled = false;
    if (fieldGf) fieldGf.style.display = '';
    if (inpSuc) inpSuc.disabled = false;
    if (fieldInp) fieldInp.style.display = '';
  }
}

// ── BANDEJA DE ENTRADA (GMAIL PRE-PASO A PAGO) ────────────────────────────────
window.bandejaEmails = [];
window.bandejaNewIds = new Set();
let bandejaLoading = false;
let bandejaLastSignature = '';

function getBandejaSignature(correos) {
  return (correos || []).map(c => {
    const fStr = (c.facturas || []).map(f => `${f.idClave || f.uuid}:${f.estatus}:${f.sucursal}`).join(',');
    const aStr = (c.adjuntosExtra || []).length;
    return `${c.messageId}[${fStr}|${aStr}]`;
  }).join('||');
}

function showBandejaToast(nuevosCorreos) {
  if (!Array.isArray(nuevosCorreos) || nuevosCorreos.length === 0) return;
  let container = document.getElementById('bandeja-toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'bandeja-toast-container';
    container.style.cssText = 'position:fixed; bottom:22px; right:22px; z-index:99999; display:flex; flex-direction:column; gap:10px; max-width:380px;';
    document.body.appendChild(container);
  }

  nuevosCorreos.forEach(c => {
    const primera = (c.facturas && c.facturas[0]) || {};
    const emisor = primera.nombreEmisor || c.fromName || 'Proveedor';
    const monto = primera.total ? fmtMonto(String(primera.total), primera.moneda || 'MXN') : '';
    const toast = document.createElement('div');
    toast.style.cssText = 'background:#0f172a; color:#f8fafc; padding:14px 16px; border-radius:12px; border-left:4px solid #10b981; box-shadow:0 12px 28px rgba(0,0,0,0.28); font-size:13px; cursor:pointer; transition:all .25s ease;';
    toast.innerHTML = `
      <div style="font-weight:800; color:#34d399; margin-bottom:4px; display:flex; align-items:center; justify-content:space-between;">
        <span>📬 Nueva factura en Bandeja</span>
        <span style="font-size:11px; color:#94a3b8;">Ahora</span>
      </div>
      <div style="font-weight:700; color:#fff; margin-bottom:2px;">${esc(emisor)} ${monto ? `<span style="color:#60a5fa;">(${esc(monto)})</span>` : ''}</div>
      <div style="font-size:11px; color:#cbd5e1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">Asunto: ${esc(c.subject || '')}</div>
    `;
    toast.onclick = () => {
      switchMainView('bandeja');
      toast.remove();
    };
    container.appendChild(toast);
    setTimeout(() => {
      if (toast.parentNode) toast.remove();
    }, 8500);
  });
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getAttachmentIcon(filename = '') {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return '📑';
  if (lower.endsWith('.xml')) return '📄';
  if (/\.(png|jpg|jpeg|gif|webp)$/.test(lower)) return '🖼️';
  if (/\.(xls|xlsx|csv)$/.test(lower)) return '📊';
  if (/\.(doc|docx)$/.test(lower)) return '📝';
  if (/\.(zip|rar)$/.test(lower)) return '🗜️';
  return '📎';
}

function fmtEmailDate(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return d.toLocaleDateString('es-MX', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

const BANDEJA_LOCAL_CACHE_KEY = 'bandeja_instant_cache_v1';

function saveBandejaInstantCache(correos) {
  try {
    localStorage.setItem(BANDEJA_LOCAL_CACHE_KEY, JSON.stringify(correos || []));
  } catch (e) {}
}

function restoreBandejaInstantCache() {
  try {
    const raw = localStorage.getItem(BANDEJA_LOCAL_CACHE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      window.bandejaEmails = parsed;
      bandejaLastSignature = getBandejaSignature(parsed);
      renderBandeja();
      return true;
    }
  } catch (e) {}
  return false;
}

async function loadBandeja(force = false, silent = false) {
  if (bandejaLoading && !force) return;
  bandejaLoading = true;

  const btn = document.getElementById('btn-refresh-bandeja');
  const spin = document.getElementById('spin-bandeja');
  const liveText = document.getElementById('bandeja-live-text');
  const liveDot = document.getElementById('bandeja-live-dot');

  // Si aún no hay correos en memoria, pintar de inmediato la caché local en 0.05s
  if (window.bandejaEmails.length === 0) {
    restoreBandejaInstantCache();
  }

  if (!silent) {
    if (btn) btn.disabled = true;
    if (spin) spin.style.display = 'inline-block';
  } else if (liveText) {
    liveText.textContent = 'Sincronizando...';
  }

  const listEl = document.getElementById('bandeja-list');
  if (!silent && listEl && window.bandejaEmails.length === 0) {
    listEl.innerHTML = `
      <div class="card" style="text-align:center; padding:45px 20px; color:#475569;">
        <div style="font-size:32px; margin-bottom:10px;">📬</div>
        <div style="font-weight:600; font-size:15px;">Sincronizando tu Bandeja de Gmail...</div>
        <div style="font-size:13px; color:#64748b; margin-top:4px;">Buscando correos con facturas (.xml + .pdf) y agrupando su documentación adjunta.</div>
      </div>
    `;
  }

  try {
    const anio = document.getElementById('bandeja-anio')?.value || 'todos';
    const mes = document.getElementById('bandeja-mes')?.value || 'todos';
    let res = await fetch(`/api/mail/inbox?anio=${encodeURIComponent(anio)}&mes=${encodeURIComponent(mes)}`, { cache: 'no-store' });
    let rawText = await res.text();
    if (!rawText || !rawText.trim() || res.status >= 502) {
      // Reintento automático si el servidor estaba despertando del reposo
      await new Promise(r => setTimeout(r, 1500));
      res = await fetch(`/api/mail/inbox?anio=${encodeURIComponent(anio)}&mes=${encodeURIComponent(mes)}`, { cache: 'no-store' });
      rawText = await res.text();
    }
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch (parseErr) {
      data = null;
    }
    if (!data) {
      throw new Error('WAKEUP_RETRY');
    }

    const banner = document.getElementById('bandeja-auth-banner');

    if (!res.ok || !data.ok) {
      if (data.needsAuth || data.needsGmailScope || res.status === 401 || res.status === 403) {
        if (!silent) {
          if (banner) banner.style.display = 'block';
          if (listEl && window.bandejaEmails.length === 0) {
            listEl.innerHTML = `
              <div class="card empty-state" style="padding:45px 24px;">
                <div class="empty-icon">🔐</div>
                <div class="empty-title">Conecta tu correo de Gmail para ver tus facturas recibidas</div>
                <div class="empty-sub" style="max-width:520px; margin:8px auto 20px;">
                  Haz clic en el botón de abajo para autorizar por única vez la lectura de correos con facturas (<code>.xml</code> y <code>.pdf</code>) y sus anexos.
                </div>
                <button class="btn btn-primary" onclick="authGoogle()" style="padding:10px 22px; font-size:14px;">
                  🔗 Conectar y Autorizar Gmail
                </button>
              </div>
            `;
          }
        }
        return;
      }
      throw new Error(data.error || 'Error al consultar la bandeja de entrada');
    }

    if (banner) banner.style.display = 'none';
    // Filtrar Google Payments en cliente de forma inmediata y respetar cambios optimistas en vuelo
    const nowTs = Date.now();
    const pendingOverrides = window.bandejaPendingOverrides || new Map();
    const nuevosFiltrados = (data.correos || []).filter(c => {
      const msgKey = `MSG_${c.messageId || ''}`.toUpperCase();
      const msgOverride = pendingOverrides.get(msgKey);
      if (msgOverride && msgOverride.expiresAt > nowTs && msgOverride.estatus === 'borrado') return false;

      const s = `${c.fromName || ''} ${c.fromEmail || ''} ${c.subject || ''}`.toLowerCase();
      if (s.includes('google payments') || s.includes('payments-noreply@google.com')) return false;
      c.facturas = (c.facturas || []).filter(f => {
        const em = `${f.nombreEmisor || ''} ${f.rfcEmisor || ''}`.toUpperCase();
        if (em.includes('GOOGLE CLOUD') || em.includes('GCM221031837')) return false;

        const uKey = String(f.uuid || '').trim().toUpperCase();
        const idKey = String(f.idClave || '').trim().toUpperCase();
        const ov = (uKey && pendingOverrides.get(uKey)) || (idKey && pendingOverrides.get(idKey));
        if (ov && ov.expiresAt > nowTs) {
          if (ov.estatus === 'borrado') return false;
          f.estatus = ov.estatus;
          f.origenEstatus = 'manual';
        }
        return true;
      });
      return c.facturas.length > 0;
    });

    // Detectar si llegaron correos nuevos durante una actualización en segundo plano
    const prevIds = new Set((window.bandejaEmails || []).map(c => c.messageId));
    if (prevIds.size > 0) {
      const recienLlegados = nuevosFiltrados.filter(c => !prevIds.has(c.messageId));
      if (recienLlegados.length > 0) {
        recienLlegados.forEach(c => window.bandejaNewIds.add(c.messageId));
        showBandejaToast(recienLlegados);
      }
    }

    const newSig = getBandejaSignature(nuevosFiltrados);
    const changed = newSig !== bandejaLastSignature;
    window.bandejaEmails = nuevosFiltrados;
    bandejaLastSignature = newSig;

    if (mes === 'todos') {
      saveBandejaInstantCache(nuevosFiltrados);
    }

    if (!silent || changed) {
      renderBandeja();
    }

    if (liveText) {
      const nowStr = new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      liveText.textContent = `En vivo · ${nowStr}`;
    }
    if (liveDot) {
      liveDot.style.background = '#10b981';
    }
  } catch (err) {
    console.warn('Reconectando Bandeja en segundo plano:', err.message);
    if (liveText) {
      liveText.textContent = '⚡ Conectando servidor...';
    }
    // Si aún no había caché local guardada, mostrar aviso amigable de reconexión automática (sin pantalla de error)
    if (listEl && window.bandejaEmails.length === 0) {
      listEl.innerHTML = `
        <div class="card" style="text-align:center; padding:45px 24px; color:#334155;">
          <div style="font-size:32px; margin-bottom:10px;">⚡</div>
          <div style="font-weight:700; font-size:15px;">Despertando el servidor de correos...</div>
          <div style="font-size:13px; color:#64748b; margin-top:6px;">Conectando automáticamente en unos segundos (no necesitas recargar la página).</div>
        </div>
      `;
    }
    // Reintentar automáticamente en 5 segundos sin molestar al usuario
    setTimeout(() => {
      if (userEmp === '9997') loadBandeja(false, window.bandejaEmails.length > 0);
    }, 5000);
  } finally {
    bandejaLoading = false;
    if (btn) btn.disabled = false;
    if (spin) spin.style.display = 'none';
  }
}

function renderBandeja() {
  const listEl = document.getElementById('bandeja-list');
  if (!listEl) return;

  const search = (document.getElementById('bandeja-search')?.value || '').trim().toLowerCase();
  const estatusFilter = document.getElementById('bandeja-estatus')?.value || 'todos';
  const sucursalFilter = document.getElementById('bandeja-sucursal')?.value || 'todas';

  let totalFacturas = 0;
  let totalPendientes = 0;
  let totalProcesadas = 0;
  let montoPendiente = 0;

  // Primero contabilizar KPIs globales (respetando sucursal)
  for (const correo of window.bandejaEmails) {
    for (const f of (correo.facturas || [])) {
      if (sucursalFilter !== 'todas' && f.sucursal !== sucursalFilter) continue;
      if (f.estatus === 'descartado' && estatusFilter !== 'descartado') {
        // No inflar pendientes con descartados
        continue;
      }
      totalFacturas++;
      if (f.estatus === 'procesado') {
        totalProcesadas++;
      } else if (f.estatus === 'pendiente') {
        totalPendientes++;
        montoPendiente += Number(f.total) || 0;
      }
    }
  }

  const elTotal = document.getElementById('bandeja-stat-total');
  const elPend = document.getElementById('bandeja-stat-pendientes');
  const elProc = document.getElementById('bandeja-stat-procesadas');
  const elMonto = document.getElementById('bandeja-stat-monto');
  const badgeTab = document.getElementById('bandeja-badge-pendientes');

  if (elTotal) elTotal.textContent = String(totalFacturas);
  if (elPend) elPend.textContent = String(totalPendientes);
  if (elProc) elProc.textContent = String(totalProcesadas);
  if (elMonto) elMonto.textContent = fmtMonto(String(montoPendiente), 'MXN');
  if (badgeTab) {
    badgeTab.textContent = String(totalPendientes);
    badgeTab.style.display = totalPendientes > 0 ? 'inline-flex' : 'none';
  }

  // Filtrar correos y sus facturas para renderizar las tarjetas (Opción A)
  const cardsHtml = [];

  for (const correo of window.bandejaEmails) {
    const facturasFiltradas = [];
    (correo.facturas || []).forEach((f, idxOriginal) => {
      if (sucursalFilter !== 'todas' && f.sucursal !== sucursalFilter) return;

      if (estatusFilter === 'todos') {
        if (f.estatus === 'descartado') return; // Ocultar descartados en vista 'Todos' a menos que se elija 'Descartados'
      } else if (f.estatus !== estatusFilter) {
        return;
      }

      if (search) {
        const hay = `${correo.fromName} ${correo.fromEmail} ${correo.subject} ${f.nombreEmisor} ${f.rfcEmisor} ${f.folio} ${f.uuid} ${f.concepto}`.toLowerCase();
        if (!hay.includes(search)) return;
      }

      facturasFiltradas.push({ f, idxOriginal });
    });

    if (facturasFiltradas.length === 0) continue;

    const hasPending = facturasFiltradas.some(x => x.f.estatus === 'pendiente');
    const allProcessed = facturasFiltradas.every(x => x.f.estatus === 'procesado');
    const cardStateClass = hasPending ? 'has-pending' : (allProcessed ? 'all-processed' : '');

    const invoicesHtml = facturasFiltradas.map(({ f, idxOriginal }) => {
      const xmlUrl = `/api/mail/attachment/${encodeURIComponent(correo.messageId)}/${encodeURIComponent(f.xml.attachmentId)}?filename=${encodeURIComponent(f.xml.filename)}&mimeType=application/xml`;
      const pdfChip = f.pdf
        ? `<a href="/api/mail/attachment/${encodeURIComponent(correo.messageId)}/${encodeURIComponent(f.pdf.attachmentId)}?filename=${encodeURIComponent(f.pdf.filename)}&mimeType=application/pdf" target="_blank" class="bandeja-file-chip pdf" title="Abrir PDF de la factura en nueva pestaña">📕 ${esc(f.pdf.filename)} <span style="opacity:.75;">(👁️ Ver)</span></a>`
        : `<span class="bandeja-file-chip" style="border-color:#fde68a; background:#fffbeb; color:#b45309; cursor:default;">⚠️ Sin PDF de factura adjunto</span>`;

      let statusPill = '';
      if (f.estatus === 'procesado') {
        const subLbl = f.origenEstatus === 'gastos_db' ? 'En Control de Gastos' : 'Marcado Manual';
        statusPill = `<span class="bandeja-status-pill procesado">✅ PROCESADO · ${subLbl}</span>`;
      } else if (f.estatus === 'descartado') {
        statusPill = `<span class="bandeja-status-pill descartado">🚫 DESCARTADO</span>`;
      } else {
        statusPill = `<span class="bandeja-status-pill pendiente">⏳ PENDIENTE</span>`;
      }

      const selectId = `bandeja-suc-${correo.messageId}-${idxOriginal}`;
      const disableSuc = userRole !== 'admin' ? 'disabled' : '';
      const sucursalSelector = `
        <select id="${selectId}" style="padding:5px 8px; font-size:12px; border-radius:6px; border:1px solid #cbd5e1; background:#fff; color:#1e293b; font-weight:600;" ${disableSuc} title="Sucursal destino para procesar el pago">
          <option value="Toyota Chiapas" ${f.sucursal === 'Toyota Chiapas' ? 'selected' : ''}>🏢 Oriente (Chiapas)</option>
          <option value="Toyota Farrera Poniente" ${f.sucursal === 'Toyota Farrera Poniente' ? 'selected' : ''}>🏢 Poniente</option>
        </select>
      `;

      let actionBtns = '';
      if (f.estatus === 'pendiente') {
        actionBtns = `
          <button class="btn btn-outline" style="padding:5px 10px; font-size:11px; color:#15803d; border-color:#86efac;" onclick="cambiarEstatusBandeja('${esc(correo.messageId)}', '${esc(f.idClave)}', '${esc(f.uuid)}', 'procesado')" title="Marcar manualmente como ya procesado">
            ✓ Marcar Procesado
          </button>
          <button class="btn btn-outline" style="padding:5px 10px; font-size:11px; color:#dc2626; border-color:#fca5a5; background:#fef2f2;" onclick="borrarFacturaBandeja('${esc(correo.messageId)}', '${esc(f.idClave)}', '${esc(f.uuid)}')" title="Borrar permanentemente esta factura recibida por error">
            🗑️ Borrar
          </button>
          <button class="btn btn-primary" id="btn-proc-${correo.messageId}-${idxOriginal}" style="padding:6px 14px; font-size:12px; font-weight:700;" onclick="procesarFacturaDesdeBandeja('${esc(correo.messageId)}', ${idxOriginal})">
            ⚡ Procesar a Pago →
          </button>
        `;
      } else {
        const revertBtn = f.origenEstatus !== 'gastos_db'
          ? `<button class="btn btn-outline" style="padding:5px 10px; font-size:11px;" onclick="cambiarEstatusBandeja('${esc(correo.messageId)}', '${esc(f.idClave)}', '${esc(f.uuid)}', 'pendiente')">↩ Volver a Pendiente</button>`
          : '';
        actionBtns = `
          ${revertBtn}
          <button class="btn btn-outline" style="padding:5px 10px; font-size:11px; color:#dc2626; border-color:#fca5a5; background:#fef2f2;" onclick="borrarFacturaBandeja('${esc(correo.messageId)}', '${esc(f.idClave)}', '${esc(f.uuid)}')" title="Borrar permanentemente de la Bandeja">
            🗑️ Borrar
          </button>
          <button class="btn btn-outline" id="btn-proc-${correo.messageId}-${idxOriginal}" style="padding:5px 12px; font-size:12px;" onclick="procesarFacturaDesdeBandeja('${esc(correo.messageId)}', ${idxOriginal})" title="Cargar de nuevo en el Flujo de Facturas">
            ⚡ Cargar en Flujo →
          </button>
        `;
      }

      return `
        <div class="bandeja-invoice-box ${f.estatus}">
          <div class="bandeja-invoice-top">
            <div class="bandeja-invoice-meta">
              <span style="font-weight:700; color:#0f172a; font-size:14px;">🏢 ${esc(f.nombreEmisor)}</span>
              <span style="font-size:12px; color:#64748b;">RFC: ${esc(f.rfcEmisor)}</span>
              <span style="background:#e2e8f0; padding:2px 8px; border-radius:4px; font-weight:700; font-size:12px;">Folio: ${esc(f.folio)}</span>
              <span style="font-weight:800; color:#2563eb; font-size:14px;">${fmtMonto(String(f.total), f.moneda)}</span>
              ${f.fechaFactura ? `<span style="font-size:12px; color:#475569;">📅 Factura: ${fmtFecha(f.fechaFactura)}</span>` : ''}
            </div>
            <div>${statusPill}</div>
          </div>

          ${f.concepto ? `<div class="bandeja-invoice-concepto"><strong>Concepto:</strong> ${esc(f.concepto)} <span style="color:#94a3b8; font-size:11px; margin-left:6px;">(UUID: ${esc(f.uuid)})</span></div>` : `<div class="bandeja-invoice-concepto" style="color:#94a3b8;">UUID: ${esc(f.uuid)}</div>`}

          <div class="bandeja-invoice-bottom">
            <div class="bandeja-files-row">
              <a href="${xmlUrl}" target="_blank" class="bandeja-file-chip xml" title="Ver o descargar archivo XML">📄 ${esc(f.xml.filename)}</a>
              ${pdfChip}
            </div>
            <div class="bandeja-actions-row">
              ${sucursalSelector}
              ${actionBtns}
            </div>
          </div>
        </div>
      `;
    }).join('');

    // Sección de Documentación adicional adjunta en el mismo correo
    let extraDocsHtml = '';
    if (Array.isArray(correo.adjuntosExtra) && correo.adjuntosExtra.length > 0) {
      const chips = correo.adjuntosExtra.map(att => {
        const icon = getAttachmentIcon(att.filename);
        const url = `/api/mail/attachment/${encodeURIComponent(correo.messageId)}/${encodeURIComponent(att.attachmentId)}?filename=${encodeURIComponent(att.filename)}&mimeType=${encodeURIComponent(att.mimeType || 'application/octet-stream')}`;
        return `<a href="${url}" target="_blank" class="bandeja-file-chip extra" title="Abrir documento adjunto en nueva pestaña">${icon} ${esc(att.filename)} <span style="opacity:.7;">(👁️ Ver)</span></a>`;
      }).join('');

      extraDocsHtml = `
        <div class="bandeja-extra-docs">
          <div class="bandeja-extra-title">📎 Documentación adicional adjunta en este correo (${correo.adjuntosExtra.length}):</div>
          <div class="bandeja-files-row">${chips}</div>
        </div>
      `;
    }

    // Contabilizar cuántos archivos totales tiene el correo (XML + PDFs + Adjuntos adicionales)
    let totalArchivosCorreo = 0;
    (correo.facturas || []).forEach(f => {
      if (f.xml && f.xml.attachmentId) totalArchivosCorreo++;
      if (f.pdf && f.pdf.attachmentId) totalArchivosCorreo++;
    });
    if (Array.isArray(correo.adjuntosExtra)) {
      totalArchivosCorreo += correo.adjuntosExtra.length;
    }

    const isNewArrival = window.bandejaNewIds && window.bandejaNewIds.has(correo.messageId);
    const newBadgeHtml = isNewArrival
      ? `<span style="background:#10b981; color:#fff; font-size:10px; font-weight:800; padding:2px 8px; border-radius:999px; margin-left:6px; letter-spacing:.03em;">✨ NUEVO</span>`
      : '';

    cardsHtml.push(`
      <div class="bandeja-email-card ${cardStateClass}" style="${isNewArrival ? 'box-shadow:0 0 0 2px #10b981, 0 8px 20px rgba(16,185,129,0.12);' : ''}">
        <div class="bandeja-email-header">
          <div>
            <div class="bandeja-sender-title">
              <span>✉️ ${esc(correo.fromName)}</span>
              <span class="bandeja-sender-email">&lt;${esc(correo.fromEmail)}&gt;</span>
              ${newBadgeHtml}
            </div>
            <div class="bandeja-subject">Asunto: <strong>${esc(correo.subject)}</strong></div>
          </div>
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <button class="btn btn-outline" id="btn-dl-all-${correo.messageId}" onclick="descargarTodosArchivosCorreo('${esc(correo.messageId)}')" style="padding:5px 12px; font-size:12px; font-weight:700; color:#1d4ed8; border-color:#93c5fd; background:#eff6ff; display:inline-flex; align-items:center; gap:6px;" title="Descargar XML, PDF de factura y todos los anexos de este correo a tu carpeta de Descargas">
              ⬇️ Descargar Todo (${totalArchivosCorreo})
            </button>
            <button class="btn btn-outline" onclick="borrarCorreoBandeja('${esc(correo.messageId)}')" style="padding:5px 11px; font-size:12px; font-weight:700; color:#dc2626; border-color:#fca5a5; background:#fef2f2; display:inline-flex; align-items:center; gap:5px;" title="Borrar permanentemente este correo de la Bandeja de Entrada">
              🗑️ Borrar
            </button>
            <div class="bandeja-date-badge">📅 ${fmtEmailDate(correo.fechaMs)}</div>
          </div>
        </div>

        <div style="font-size:12px; font-weight:700; color:#475569; margin-bottom:8px;">
          🧾 Facturas detectadas en este correo (${facturasFiltradas.length}):
        </div>
        ${invoicesHtml}
        ${extraDocsHtml}
      </div>
    `);
  }

  if (cardsHtml.length === 0) {
    const mesSel = document.getElementById('bandeja-mes');
    const isFilteredMonth = mesSel && mesSel.value !== 'todos';
    listEl.innerHTML = `
      <div class="card empty-state">
        <div class="empty-icon">📭</div>
        <div class="empty-title">No se encontraron correos con facturas para estos filtros</div>
        <div class="empty-sub">Prueba cambiando el mes, el estatus o limpiando el cuadro de búsqueda.</div>
        ${isFilteredMonth ? `<button class="btn btn-outline" style="margin-top:14px;" onclick="document.getElementById('bandeja-mes').value='todos'; loadBandeja();">📅 Ver todos los meses del año</button>` : ''}
      </div>
    `;
  } else {
    listEl.innerHTML = cardsHtml.join('');
  }
}

async function descargarTodosArchivosCorreo(messageId) {
  const correo = window.bandejaEmails.find(c => c.messageId === messageId);
  if (!correo) return;

  const archivos = [];
  (correo.facturas || []).forEach(f => {
    if (f.xml && f.xml.attachmentId) {
      archivos.push({
        filename: f.xml.filename,
        attachmentId: f.xml.attachmentId,
        mimeType: f.xml.mimeType || 'application/xml'
      });
    }
    if (f.pdf && f.pdf.attachmentId) {
      archivos.push({
        filename: f.pdf.filename,
        attachmentId: f.pdf.attachmentId,
        mimeType: f.pdf.mimeType || 'application/pdf'
      });
    }
  });

  if (Array.isArray(correo.adjuntosExtra)) {
    correo.adjuntosExtra.forEach(att => {
      if (att && att.attachmentId) {
        archivos.push({
          filename: att.filename,
          attachmentId: att.attachmentId,
          mimeType: att.mimeType || 'application/octet-stream'
        });
      }
    });
  }

  if (archivos.length === 0) return alert('No hay archivos para descargar en este correo.');

  const btn = document.getElementById(`btn-dl-all-${messageId}`);
  const origHtml = btn ? btn.innerHTML : '';
  if (btn) btn.disabled = true;

  try {
    for (let i = 0; i < archivos.length; i++) {
      const item = archivos[i];
      if (btn) btn.innerHTML = `⏳ Descargando ${i + 1}/${archivos.length}...`;

      const url = `/api/mail/attachment/${encodeURIComponent(messageId)}/${encodeURIComponent(item.attachmentId)}?filename=${encodeURIComponent(item.filename)}&mimeType=${encodeURIComponent(item.mimeType)}&download=1`;
      const res = await fetch(url);
      if (!res.ok) continue;
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);

      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = item.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);

      // Pequeña pausa entre descargas para que el navegador permita bajar todos los archivos sueltos
      await new Promise(r => setTimeout(r, 300));
    }

    if (btn) {
      btn.innerHTML = `✅ Descargados (${archivos.length})`;
      setTimeout(() => {
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }, 2200);
    }
  } catch (err) {
    alert('Error al descargar archivos: ' + err.message);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  }
}

if (!window.bandejaPendingOverrides) {
  window.bandejaPendingOverrides = new Map();
}

function setBandejaPendingOverride(keys, estatus, ttlMs = 15000) {
  const expiresAt = Date.now() + ttlMs;
  for (const k of keys) {
    const clean = String(k || '').trim().toUpperCase();
    if (clean) window.bandejaPendingOverrides.set(clean, { estatus, expiresAt });
  }
}

function clearBandejaPendingOverride(keys) {
  for (const k of keys) {
    const clean = String(k || '').trim().toUpperCase();
    if (clean) window.bandejaPendingOverrides.delete(clean);
  }
}

async function cambiarEstatusBandeja(messageId, idClave, uuid, nuevoEstatus) {
  const keys = [uuid, idClave].filter(Boolean);
  const previousStates = [];

  // 1. Actualización optimista inmediata en pantalla (0 ms de espera percibida)
  for (const correo of window.bandejaEmails) {
    for (const f of (correo.facturas || [])) {
      if ((uuid && f.uuid === uuid) || (idClave && f.idClave === idClave)) {
        previousStates.push({ factura: f, estatus: f.estatus, origenEstatus: f.origenEstatus });
        f.estatus = nuevoEstatus;
        f.origenEstatus = 'manual';
      }
    }
  }
  setBandejaPendingOverride(keys, nuevoEstatus, 20000);
  saveBandejaInstantCache(window.bandejaEmails);
  bandejaLastSignature = getBandejaSignature(window.bandejaEmails);
  renderBandeja();

  // 2. Guardar en servidor en segundo plano
  try {
    const res = await fetch('/api/mail/estatus', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId, idClave, uuid, estatus: nuevoEstatus })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Desconocido');
    }
    // Mantener una breve protección (5s) contra cualquier polling previo en vuelo
    setBandejaPendingOverride(keys, nuevoEstatus, 5000);
  } catch (err) {
    // Revertir solo si falló realmente en el servidor
    clearBandejaPendingOverride(keys);
    for (const prev of previousStates) {
      prev.factura.estatus = prev.estatus;
      prev.factura.origenEstatus = prev.origenEstatus;
    }
    saveBandejaInstantCache(window.bandejaEmails);
    bandejaLastSignature = getBandejaSignature(window.bandejaEmails);
    renderBandeja();
    alert('Error al actualizar estatus: ' + err.message);
  }
}

async function borrarFacturaBandeja(messageId, idClave, uuid) {
  if (!confirm('¿Deseas borrar permanentemente esta factura de tu Bandeja de Entrada?')) return;
  try {
    // Eliminar al instante de la pantalla y de la caché local
    setBandejaPendingOverride([uuid, idClave], 'borrado', 20000);
    window.bandejaEmails = window.bandejaEmails.map(c => {
      if (c.messageId !== messageId) return c;
      return {
        ...c,
        facturas: (c.facturas || []).filter(f => {
          if (uuid && f.uuid === uuid) return false;
          if (idClave && f.idClave === idClave) return false;
          return true;
        })
      };
    }).filter(c => (c.facturas || []).length > 0);
    saveBandejaInstantCache(window.bandejaEmails);
    bandejaLastSignature = getBandejaSignature(window.bandejaEmails);
    renderBandeja();

    await fetch('/api/mail/estatus', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId, idClave, uuid, estatus: 'borrado' })
    });
  } catch (err) {
    console.error('Error al borrar factura de bandeja:', err);
  }
}

async function borrarCorreoBandeja(messageId) {
  if (!confirm('¿Deseas borrar permanentemente este correo de tu Bandeja de Entrada?')) return;
  try {
    // Eliminar al instante de la pantalla y de la caché local
    setBandejaPendingOverride([`MSG_${messageId}`], 'borrado', 20000);
    window.bandejaEmails = window.bandejaEmails.filter(c => c.messageId !== messageId);
    saveBandejaInstantCache(window.bandejaEmails);
    bandejaLastSignature = getBandejaSignature(window.bandejaEmails);
    renderBandeja();

    await fetch(`/api/mail/correo/${encodeURIComponent(messageId)}`, {
      method: 'DELETE'
    });
  } catch (err) {
    console.error('Error al borrar correo de bandeja:', err);
  }
}

async function procesarFacturaDesdeBandeja(messageId, idxFactura) {
  const correo = window.bandejaEmails.find(c => c.messageId === messageId);
  if (!correo || !correo.facturas || !correo.facturas[idxFactura]) {
    return alert('No se encontró la factura seleccionada.');
  }

  const factura = correo.facturas[idxFactura];
  const btn = document.getElementById(`btn-proc-${messageId}-${idxFactura}`);
  const selectEl = document.getElementById(`bandeja-suc-${messageId}-${idxFactura}`);
  const chosenSucursalName = selectEl ? selectEl.value : (factura.sucursal || 'Toyota Chiapas');

  // Mapear nombre de sucursal al Folder ID de Drive usado en #inp-sucursal
  const folderId = chosenSucursalName.includes('Poniente')
    ? '1HNbEOOw5sm37AfFZ1JSgKtKcAL-qqpjN'
    : '1t-dylPS1zV54AJE2eGozKJDR4RqUtNO7';

  const origText = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳ Cargando archivos...';
  }

  try {
    // 1. Descargar XML desde Gmail
    const xmlUrl = `/api/mail/attachment/${encodeURIComponent(messageId)}/${encodeURIComponent(factura.xml.attachmentId)}?filename=${encodeURIComponent(factura.xml.filename)}&mimeType=application/xml`;
    const xmlRes = await fetch(xmlUrl);
    if (!xmlRes.ok) throw new Error('No se pudo descargar el archivo XML del correo.');
    const xmlBlob = await xmlRes.blob();
    const xmlFile = new File([xmlBlob], factura.xml.filename, { type: 'text/xml' });

    // 2. Descargar PDF desde Gmail (si viene adjunto en el correo)
    let pdfFile = null;
    if (factura.pdf && factura.pdf.attachmentId) {
      const pdfUrl = `/api/mail/attachment/${encodeURIComponent(messageId)}/${encodeURIComponent(factura.pdf.attachmentId)}?filename=${encodeURIComponent(factura.pdf.filename)}&mimeType=application/pdf`;
      const pdfRes = await fetch(pdfUrl);
      if (pdfRes.ok) {
        const pdfBlob = await pdfRes.blob();
        pdfFile = new File([pdfBlob], factura.pdf.filename, { type: 'application/pdf' });
      }
    }

    // 3. Limpiar flujo anterior y cargar archivos en memoria
    resetFlow();

    state.xmlFile = xmlFile;
    document.getElementById('name-xml').textContent = xmlFile.name;
    document.getElementById('tag-xml').classList.add('show');

    if (pdfFile) {
      state.pdfFile = pdfFile;
      document.getElementById('name-pdf').textContent = pdfFile.name;
      document.getElementById('tag-pdf').classList.add('show');
    }

    // 4. Ajustar sucursal destino
    const inpSuc = document.getElementById('inp-sucursal');
    if (inpSuc) {
      inpSuc.value = folderId;
      state.sucursalFolderId = folderId;
    }

    // 5. Cambiar a la pestaña de Flujo de Facturas
    switchMainView('facturas');

    // 6. Si tenemos ambos archivos (XML + PDF), avanzar directo al Paso 2 (Validación SAT)
    if (state.xmlFile && state.pdfFile) {
      goStep1();
    } else {
      showErr('err-step0', 'Se cargó el XML desde el correo, pero este correo no traía el PDF de la factura. Selecciona el PDF manualmente para continuar.');
    }
  } catch (err) {
    alert('Error al cargar factura desde el correo: ' + err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origText;
    }
  }
}

// ── Alertas a Teléfono vía Telegram ──────────────────────────────────────────
function toggleTelegramModal() {
  const panel = document.getElementById('bandeja-telegram-panel');
  if (!panel) return;
  const isHidden = panel.style.display === 'none' || !panel.style.display;
  panel.style.display = isHidden ? 'block' : 'none';
  if (isHidden) {
    loadTelegramStatus();
  }
}

async function loadTelegramStatus() {
  try {
    const res = await fetch('/api/mail/telegram/status', { cache: 'no-store' });
    const data = await res.json();
    if (!data.ok) return;

    const btnTop = document.getElementById('btn-telegram-bandeja');
    const pill = document.getElementById('tg-status-pill');
    const connBox = document.getElementById('tg-connected-box');
    const connTitle = document.getElementById('tg-connected-title');
    const connSub = document.getElementById('tg-connected-sub');

    if (data.configured && data.enabled) {
      if (btnTop) {
        btnTop.innerHTML = '📲 Telegram Activo ✅';
        btnTop.style.background = '#ecfdf5';
        btnTop.style.borderColor = '#6ee7b7';
        btnTop.style.color = '#047857';
      }
      if (pill) {
        pill.textContent = 'Activo 24/7';
        pill.style.background = '#d1fae5';
        pill.style.color = '#065f46';
      }
      if (connBox) connBox.style.display = 'block';
      if (connTitle) {
        connTitle.textContent = `✅ Conectado a ${data.chatName || 'tu Teléfono'}${data.botUsername ? ` (@${data.botUsername})` : ''}`;
      }
      if (connSub) {
        connSub.textContent = `Chat ID: ${data.chatId} · Recibiendo alertas con PDF adjunto cuando llega una factura nueva.`;
      }
    } else {
      if (btnTop) {
        btnTop.innerHTML = '📲 Alertas Telegram';
        btnTop.style.background = '#f0f9ff';
        btnTop.style.borderColor = '#38bdf8';
        btnTop.style.color = '#0284c7';
      }
      if (pill) {
        pill.textContent = 'Sin vincular';
        pill.style.background = '#e2e8f0';
        pill.style.color = '#475569';
      }
      if (connBox) connBox.style.display = 'none';
    }
  } catch (err) {
    console.warn('Error verificando estatus Telegram:', err);
  }
}

async function connectTelegramAlert() {
  const tokenEl = document.getElementById('inp-tg-token');
  const chatEl = document.getElementById('inp-tg-chatid');
  const btn = document.getElementById('btn-tg-connect');
  const msgEl = document.getElementById('tg-feedback-msg');

  const botToken = (tokenEl?.value || '').trim();
  const chatId = (chatEl?.value || '').trim();

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳ Verificando Bot...';
  }
  if (msgEl) msgEl.style.display = 'none';

  try {
    const res = await fetch('/api/mail/telegram/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botToken, chatId })
    });
    const data = await res.json();

    if (!res.ok || !data.ok) {
      if (msgEl) {
        msgEl.style.display = 'block';
        if (data.needsStartMsg && data.botUsername) {
          msgEl.style.color = '#b45309';
          msgEl.innerHTML = `👉 <strong>¡Casi listo!</strong> Abre <a href="https://t.me/${esc(data.botUsername)}" target="_blank" style="color:#0284c7; font-weight:800;">@${esc(data.botUsername)} en Telegram ↗</a> desde tu celular, toca <strong>Iniciar</strong> (o mándale un <em>"Hola"</em>) y vuelve a presionar <strong>🔗 Vincular mi Teléfono</strong>.`;
        } else {
          msgEl.style.color = '#dc2626';
          msgEl.textContent = '⚠️ ' + (data.error || 'No se pudo vincular con Telegram.');
        }
      }
      return;
    }

    if (msgEl) {
      msgEl.style.display = 'block';
      msgEl.style.color = '#059669';
      msgEl.innerHTML = `🎉 <strong>¡Listo!</strong> Ya te enviamos un mensaje de confirmación a tu teléfono (<strong>${esc(data.chatName)}</strong>).`;
    }
    await loadTelegramStatus();
  } catch (err) {
    if (msgEl) {
      msgEl.style.display = 'block';
      msgEl.style.color = '#dc2626';
      msgEl.textContent = '⚠️ Error de conexión: ' + err.message;
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '🔗 Vincular mi Teléfono';
    }
  }
}

async function sendTelegramTestAlert() {
  const btn = document.getElementById('btn-tg-test');
  const orig = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳ Enviando PDF a tu teléfono...';
  }
  try {
    const res = await fetch('/api/mail/telegram/test', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Error al enviar prueba');
    if (btn) {
      btn.innerHTML = '✅ ¡Enviado a tu Telegram!';
      setTimeout(() => {
        btn.disabled = false;
        btn.innerHTML = orig;
      }, 2800);
    }
  } catch (err) {
    alert('Error al enviar prueba: ' + err.message);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = orig;
    }
  }
}

async function disconnectTelegramAlert() {
  if (!confirm('¿Deseas desvincular las alertas de Telegram de tu teléfono?')) return;
  try {
    await fetch('/api/mail/telegram/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ disconnect: true })
    });
    await loadTelegramStatus();
  } catch (err) {
    alert('Error al desvincular: ' + err.message);
  }
}

async function logout() {
  try {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login.html';
  } catch(err) {
    console.error('Logout error:', err);
  }
}

// ── Init ──────────────────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', async () => {
  await checkUserRole();

  // Inicializar filtros al mes y año corriente
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = String(now.getMonth() + 1).padStart(2, '0');
  
  const selAnio = document.getElementById('filter-anio');
  const selMes = document.getElementById('filter-mes');
  if (selAnio) selAnio.value = String(currentYear);
  if (selMes) selMes.value = currentMonth;

  const bandAnio = document.getElementById('bandeja-anio');
  if (bandAnio) bandAnio.value = String(currentYear);

  const compAnio = document.getElementById('comp-anio');
  if (compAnio) compAnio.value = String(currentYear);

  applyRoleRestrictions();

  checkGoogleAuth();
  populateCategorias();
  if (userEmp === '9997') {
    loadBandeja();
    loadComprobantes();
    loadTelegramStatus();
    // Sincronización automática en tiempo real cada 25 segundos (silenciosa, sin recargar pantalla)
    setInterval(() => {
      if (userEmp === '9997' && document.visibilityState === 'visible') {
        loadBandeja(false, true);
        loadComprobantes(false, true);
      }
    }, 25000);
    // Sincronizar también en cuanto el usuario regrese a la ventana/pestaña
    window.addEventListener('focus', () => {
      if (userEmp === '9997') {
        loadBandeja(false, true);
        loadComprobantes(false, true);
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (userEmp === '9997' && document.visibilityState === 'visible') {
        loadBandeja(false, true);
        loadComprobantes(false, true);
      }
    });
  }
  loadGastos();
  loadProveedores();
});

// ══════════════════════════════════════════════════════════════════════════════
// BANDEJA DE COMPROBANTES DE PAGO (TOYOTA CHIAPAS ORIENTE / MATRIZ)
// ══════════════════════════════════════════════════════════════════════════════

window.comprobantesItems = [];
window.comprobantesGastosDisponibles = [];
let comprobantesLoading = false;
const COMPROBANTES_CACHE_KEY = 'comprobantes_instant_cache_v1';

function saveComprobantesInstantCache(items, gastosDisp) {
  try {
    localStorage.setItem(COMPROBANTES_CACHE_KEY, JSON.stringify({ items: items || [], gastosDisp: gastosDisp || [] }));
  } catch (e) {}
}

function restoreComprobantesInstantCache() {
  try {
    const raw = localStorage.getItem(COMPROBANTES_CACHE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.items) && parsed.items.length > 0) {
      window.comprobantesItems = parsed.items;
      window.comprobantesGastosDisponibles = parsed.gastosDisp || [];
      renderComprobantes();
      return true;
    }
  } catch (e) {}
  return false;
}

async function loadComprobantes(force = false, silent = false) {
  if (comprobantesLoading && !force) return;
  comprobantesLoading = true;

  const btn = document.getElementById('btn-refresh-comprobantes');
  const spin = document.getElementById('spin-comprobantes');

  if (window.comprobantesItems.length === 0) {
    restoreComprobantesInstantCache();
  }

  if (!silent) {
    if (btn) btn.disabled = true;
    if (spin) spin.style.display = 'inline-block';
  }

  const listEl = document.getElementById('comprobantes-list');
  if (!silent && listEl && window.comprobantesItems.length === 0) {
    listEl.innerHTML = `
      <div class="card" style="text-align:center; padding:45px 20px; color:#475569;">
        <div style="font-size:32px; margin-bottom:10px;">💸</div>
        <div style="font-weight:600; font-size:15px;">Buscando Comprobantes de Pago de Toyota Chiapas...</div>
        <div style="font-size:13px; color:#64748b; margin-top:4px;">Analizando PDFs de Tesorería / CXP y emparejando automáticamente con Control de Gastos.</div>
      </div>
    `;
  }

  try {
    const anio = document.getElementById('comp-anio')?.value || 'todos';
    const mes = document.getElementById('comp-mes')?.value || 'todos';
    const res = await fetch(`/api/mail/comprobantes?anio=${encodeURIComponent(anio)}&mes=${encodeURIComponent(mes)}`, { cache: 'no-store' });
    const data = await res.json();

    if (!data.ok) {
      if (!silent && listEl && window.comprobantesItems.length === 0) {
        listEl.innerHTML = `<div class="card" style="text-align:center; padding:35px; color:#dc2626; font-weight:600;">⚠️ ${esc(data.error || 'Error al cargar comprobantes')}</div>`;
      }
      return;
    }

    window.comprobantesItems = data.comprobantes || [];
    window.comprobantesGastosDisponibles = data.gastosDisponibles || [];
    saveComprobantesInstantCache(window.comprobantesItems, window.comprobantesGastosDisponibles);
    renderComprobantes();
  } catch (err) {
    console.warn('Error cargando comprobantes:', err.message);
  } finally {
    comprobantesLoading = false;
    if (btn) btn.disabled = false;
    if (spin) spin.style.display = 'none';
  }
}

function renderComprobantes() {
  const listEl = document.getElementById('comprobantes-list');
  if (!listEl) return;

  const q = (document.getElementById('comp-search')?.value || '').trim().toLowerCase();
  const estFilter = document.getElementById('comp-estatus')?.value || 'todos';

  const items = window.comprobantesItems || [];
  let totalCount = 0;
  let pendientesCount = 0;
  let procesadosCount = 0;
  let montoTotal = 0;

  items.forEach(it => {
    totalCount++;
    const m = parseFloat(it.montoDetectado) || 0;
    if (it.estatus === 'pendiente') {
      pendientesCount++;
      montoTotal += m;
    } else if (it.estatus === 'procesado') {
      procesadosCount++;
      montoTotal += m;
    }
  });

  const elTot = document.getElementById('comp-stat-total');
  const elPend = document.getElementById('comp-stat-pendientes');
  const elProc = document.getElementById('comp-stat-procesados');
  const elMonto = document.getElementById('comp-stat-monto');
  const badgeTab = document.getElementById('comprobantes-badge-pendientes');

  if (elTot) elTot.textContent = totalCount;
  if (elPend) elPend.textContent = pendientesCount;
  if (elProc) elProc.textContent = procesadosCount;
  if (elMonto) elMonto.textContent = fmtMonto(String(montoTotal), 'MXN');

  if (badgeTab) {
    if (pendientesCount > 0) {
      badgeTab.style.display = 'inline-block';
      badgeTab.textContent = pendientesCount;
    } else {
      badgeTab.style.display = 'none';
    }
  }

  const filtered = items.filter(it => {
    if (estFilter !== 'todos' && it.estatus !== estFilter) return false;
    if (q) {
      const hay = [
        it.filename,
        it.proveedorDetectado,
        it.operacion,
        it.folioDetectado,
        it.subject,
        it.fromName,
        it.fromEmail,
        it.montoDetectado,
        it.gastoSugerido?.proveedor,
        it.gastoSugerido?.folio
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="card" style="text-align:center; padding:45px 20px; color:#64748b;">
        <div style="font-size:30px; margin-bottom:8px;">✨</div>
        <div style="font-weight:600; color:#334155;">No se encontraron comprobantes con los filtros seleccionados</div>
        <div style="font-size:13px; margin-top:4px;">Aquí aparecerán automáticamente los PDFs de comprobantes de pago de Toyota Chiapas (Oriente).</div>
      </div>
    `;
    return;
  }

  const gastosDisp = window.comprobantesGastosDisponibles || [];

  // Agrupar comprobantes por correo (messageId), exactamente igual que en Bandeja de Entrada
  const correosMap = new Map();
  filtered.forEach((it, idx) => {
    if (!correosMap.has(it.messageId)) {
      correosMap.set(it.messageId, {
        messageId: it.messageId,
        fromName: it.fromName,
        fromEmail: it.fromEmail,
        subject: it.subject,
        fechaMs: it.fechaMs,
        items: []
      });
    }
    correosMap.get(it.messageId).items.push({ it, idx });
  });

  const cardsHtml = [];

  for (const correo of correosMap.values()) {
    const hasPending = correo.items.some(x => x.it.estatus === 'pendiente');
    const allProcessed = correo.items.every(x => x.it.estatus === 'procesado');
    const cardStateClass = hasPending ? 'has-pending' : (allProcessed ? 'all-processed' : '');

    const boxesHtml = correo.items.map(({ it, idx }) => {
      const isProc = it.estatus === 'procesado';
      const isDesc = it.estatus === 'descartado';

      let statusPill = '<span class="bandeja-status-pill pendiente">⏳ PENDIENTE</span>';
      if (isProc) statusPill = '<span class="bandeja-status-pill procesado">✅ VINCULADO · En Control de Gastos</span>';
      else if (isDesc) statusPill = '<span class="bandeja-status-pill descartado">🚫 DESCARTADO</span>';

      const previewUrl = `/api/mail/attachment/${encodeURIComponent(it.messageId)}/${encodeURIComponent(it.attachmentId)}?filename=${encodeURIComponent(it.filename)}&mimeType=application%2Fpdf`;
      const downloadUrl = `${previewUrl}&download=1`;

      const sug = it.gastoSugerido;
      const selectId = `comp-gasto-sel-${idx}`;
      const btnVincularId = `btn-comp-vincular-${idx}`;
      const editRowId = `comp-edit-row-${idx}`;

      const optionsHtml = [
        `<option value="">— Selecciona factura de Control de Gastos —</option>`
      ];
      gastosDisp.forEach(g => {
        const selected = (sug && sug.id === g.id) ? 'selected' : '';
        const estTag = g.estatus === 'pagado' ? '✅ PAGADO' : '⏳ EN PROCESO';
        const montoStr = fmtMonto(String(g.monto || 0), 'MXN');
        const fechaStr = g.fecha_factura || 'S/F';
        optionsHtml.push(
          `<option value="${esc(g.id)}" ${selected}>[${estTag}] ${esc(g.proveedor)} • Folio: ${esc(g.folio || 'S/F')} • ${montoStr} (${esc(fechaStr)})</option>`
        );
      });

      const conceptoMatchHtml = sug
        ? `<div class="bandeja-invoice-concepto">
            <strong>${isProc ? '✅ Factura Pagada en Control de Gastos:' : '🎯 Factura Detectada Automáticamente:'}</strong>
            ${esc(sug.proveedor)} • <strong>Folio:</strong> ${esc(sug.folio || '—')} • <strong>Monto:</strong> ${fmtMonto(String(sug.monto || 0), 'MXN')}
            ${sug.fecha_factura ? `<span style="color:#64748b; margin-left:6px;">(📅 Factura: ${fmtFecha(sug.fecha_factura)})</span>` : ''}
          </div>`
        : `<div class="bandeja-invoice-concepto" style="color:#64748b;">
            Selecciona en la lista desplegable la factura correspondiente en Control de Gastos para vincular este pago.
          </div>`;

      const driveChipHtml = (sug && sug.comprobante_pago_url)
        ? `<a href="${esc(sug.comprobante_pago_url)}" target="_blank" class="bandeja-file-chip extra" title="Abrir comprobante guardado en Google Drive">📂 Ver en Drive ↗</a>`
        : '';

      let actionsHtml = '';
      if (it.estatus === 'pendiente') {
        actionsHtml = `
          <select id="${selectId}" style="padding:5px 8px; font-size:12px; border-radius:6px; border:1px solid #cbd5e1; background:#fff; color:#1e293b; font-weight:600; max-width:340px;">
            ${optionsHtml.join('')}
          </select>
          <button class="btn btn-outline" style="padding:5px 10px; font-size:11px; color:#dc2626; border-color:#fca5a5; background:#fef2f2;" onclick="borrarComprobanteBandeja('${esc(it.idClave)}', '${esc(it.messageId)}')" title="Borrar de la Bandeja">
            🗑️ Borrar
          </button>
          <button class="btn btn-primary" id="${btnVincularId}" style="padding:6px 14px; font-size:12px; font-weight:700;" onclick="vincularComprobanteAGasto('${esc(it.idClave)}', '${selectId}', '${btnVincularId}')">
            ⚡ Subir a Drive y Marcar PAGADO →
          </button>
        `;
      } else {
        actionsHtml = `
          ${sug && sug.id ? `<button class="btn btn-outline" id="${btnVincularId}-quick" style="padding:5px 10px; font-size:11px; color:#047857; border-color:#6ee7b7; background:#ecfdf5; font-weight:700;" onclick="vincularComprobanteAGasto('${esc(it.idClave)}', '${selectId}', '${btnVincularId}-quick')" title="Volver a subir el PDF a Google Drive y asegurar estatus PAGADO">☁️ Subir a Drive y Marcar PAGADO</button>` : ''}
          <button class="btn btn-outline" style="padding:5px 10px; font-size:11px;" onclick="toggleSelectorComprobante('${editRowId}')">
            🔄 Cambiar Gasto
          </button>
          <button class="btn btn-outline" style="padding:5px 10px; font-size:11px; color:#dc2626; border-color:#fca5a5; background:#fef2f2;" onclick="borrarComprobanteBandeja('${esc(it.idClave)}', '${esc(it.messageId)}')" title="Borrar de la Bandeja">
            🗑️ Borrar
          </button>
        `;
      }

      const hiddenRebindBox = (it.estatus !== 'pendiente')
        ? `<div id="${editRowId}" style="display:none; margin-top:10px; padding-top:10px; border-top:1px dashed #cbd5e1; align-items:center; justify-content:flex-end; gap:8px; flex-wrap:wrap;">
            <select id="${selectId}" style="padding:5px 8px; font-size:12px; border-radius:6px; border:1px solid #cbd5e1; background:#fff; color:#1e293b; font-weight:600; flex:1; min-width:240px;">
              ${optionsHtml.join('')}
            </select>
            <button class="btn btn-primary" id="${btnVincularId}" style="padding:6px 14px; font-size:12px; font-weight:700;" onclick="vincularComprobanteAGasto('${esc(it.idClave)}', '${selectId}', '${btnVincularId}')">
              ⚡ Guardar y Actualizar en Drive →
            </button>
          </div>`
        : '';

      return `
        <div class="bandeja-invoice-box ${it.estatus}">
          <div class="bandeja-invoice-top">
            <div class="bandeja-invoice-meta">
              <span style="font-weight:700; color:#0f172a; font-size:14px;">🏢 ${esc(it.proveedorDetectado || it.filename)}</span>
              ${it.operacion ? `<span style="background:#e2e8f0; padding:2px 8px; border-radius:4px; font-weight:700; font-size:12px;">Op: ${esc(it.operacion)}</span>` : ''}
              ${it.folioDetectado ? `<span style="background:#fef3c7; color:#92400e; padding:2px 8px; border-radius:4px; font-weight:700; font-size:12px;">Folio: ${esc(it.folioDetectado)}</span>` : ''}
              <span style="font-weight:800; color:#2563eb; font-size:14px;">${it.montoDetectado ? fmtMonto(String(it.montoDetectado), 'MXN') : '—'}</span>
            </div>
            <div>${statusPill}</div>
          </div>

          ${conceptoMatchHtml}

          <div class="bandeja-invoice-bottom">
            <div class="bandeja-files-row">
              <a href="${previewUrl}" target="_blank" class="bandeja-file-chip pdf" title="Abrir PDF del comprobante en nueva pestaña">📕 ${esc(it.filename)} <span style="opacity:.75;">(👁️ Ver)</span></a>
              <a href="${downloadUrl}" download="${esc(it.filename)}" class="bandeja-file-chip xml" title="Descargar PDF del comprobante a tu computadora">⬇️ Descargar PDF</a>
              ${driveChipHtml}
            </div>
            <div class="bandeja-actions-row">
              ${actionsHtml}
            </div>
          </div>
          ${hiddenRebindBox}
        </div>
      `;
    }).join('');

    cardsHtml.push(`
      <div class="bandeja-email-card ${cardStateClass}">
        <div class="bandeja-email-header">
          <div>
            <div class="bandeja-sender-title">
              <span>✉️ ${esc(correo.fromName)}</span>
              <span class="bandeja-sender-email">&lt;${esc(correo.fromEmail)}&gt;</span>
            </div>
            <div class="bandeja-subject">Asunto: <strong>${esc(correo.subject)}</strong></div>
          </div>
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <button class="btn btn-outline" onclick="descargarTodosComprobantesCorreo('${esc(correo.messageId)}')" style="padding:5px 12px; font-size:12px; font-weight:700; color:#1d4ed8; border-color:#93c5fd; background:#eff6ff; display:inline-flex; align-items:center; gap:6px;" title="Descargar todos los comprobantes PDF de este correo">
              ⬇️ Descargar Todo (${correo.items.length})
            </button>
            <div class="bandeja-date-badge">📅 ${fmtEmailDate(correo.fechaMs)}</div>
          </div>
        </div>

        <div style="font-size:12px; font-weight:700; color:#475569; margin-bottom:8px;">
          💸 Comprobantes de pago detectados en este correo (${correo.items.length}):
        </div>
        ${boxesHtml}
      </div>
    `);
  }

  listEl.innerHTML = cardsHtml.join('');
}

function toggleSelectorComprobante(rowId) {
  const el = document.getElementById(rowId);
  if (!el) return;
  el.style.display = el.style.display === 'none' ? 'flex' : 'none';
}

function descargarTodosComprobantesCorreo(messageId) {
  const items = (window.comprobantesItems || []).filter(x => x.messageId === messageId);
  items.forEach((it, i) => {
    setTimeout(() => {
      const a = document.createElement('a');
      a.href = `/api/mail/attachment/${encodeURIComponent(it.messageId)}/${encodeURIComponent(it.attachmentId)}?filename=${encodeURIComponent(it.filename)}&mimeType=application%2Fpdf&download=1`;
      a.download = it.filename || 'comprobante.pdf';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }, i * 350);
  });
}

async function vincularComprobanteAGasto(idClaveOrIdx, selectId, btnId) {
  const allItems = window.comprobantesItems || [];
  let item = allItems.find(x => x.idClave === idClaveOrIdx);
  if (!item && typeof idClaveOrIdx === 'number') {
    item = allItems[idClaveOrIdx];
  }
  if (!item) return;

  const selEl = document.getElementById(selectId);
  const gastoId = (selEl && selEl.value) ? selEl.value : (item.gastoSugerido ? item.gastoSugerido.id : '');
  if (!gastoId) {
    alert('Por favor selecciona la factura correspondiente en la lista desplegable para vincular este comprobante de pago.');
    return;
  }

  const btn = document.getElementById(btnId);
  const origText = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳ Subiendo a Drive y marcando PAGADO...';
  }

  try {
    const res = await fetch('/api/mail/comprobantes/vincular', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messageId: item.messageId,
        attachmentId: item.attachmentId,
        filename: item.filename,
        gastoId,
        idClave: item.idClave
      })
    });
    const data = await res.json();
    if (!data.ok) {
      throw new Error(data.error || 'No se pudo vincular el comprobante.');
    }

    // Actualizar en memoria inmediatamente sin esperar re-escaneo completo de Gmail
    item.estatus = 'procesado';
    if (data.gasto) {
      item.gastoSugerido = data.gasto;
    } else if (item.gastoSugerido) {
      item.gastoSugerido.estatus = 'pagado';
      item.gastoSugerido.comprobante_pago_url = data.url;
    }
    const gDisp = (window.comprobantesGastosDisponibles || []).find(g => g.id === gastoId);
    if (gDisp) {
      gDisp.estatus = 'pagado';
      gDisp.comprobante_pago_url = data.url;
    }

    saveComprobantesInstantCache(window.comprobantesItems, window.comprobantesGastosDisponibles);
    renderComprobantes();
    await loadGastos();
  } catch (err) {
    alert('Error al vincular comprobante: ' + err.message);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origText;
    }
  }
}

async function setComprobanteEstado(idClave, messageId, estatus) {
  try {
    await fetch('/api/mail/estado', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idClave, messageId, estatus })
    });
    const found = (window.comprobantesItems || []).find(x => x.idClave === idClave);
    if (found) found.estatus = estatus;
    saveComprobantesInstantCache(window.comprobantesItems, window.comprobantesGastosDisponibles);
    renderComprobantes();
  } catch (err) {
    alert('Error al actualizar estatus: ' + err.message);
  }
}

async function borrarComprobanteBandeja(idClave, messageId) {
  if (!confirm('¿Quitar este comprobante de la Bandeja de Comprobantes?')) return;
  try {
    await fetch('/api/mail/estado', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idClave, messageId, estatus: 'borrado' })
    });
    window.comprobantesItems = (window.comprobantesItems || []).filter(x => x.idClave !== idClave);
    saveComprobantesInstantCache(window.comprobantesItems, window.comprobantesGastosDisponibles);
    renderComprobantes();
  } catch (err) {
    alert('Error al quitar comprobante: ' + err.message);
  }
}

/** Helper to convert base64 to Blob for PDF display */
function b64toBlob(b64Data, contentType = '', sliceSize = 512) {
  // Clean string: remove any whitespace, newlines or Data-URI prefix
  const cleaned = b64Data.replace(/^data:application\/pdf;base64,/, '').replace(/\s/g, '');
  
  try {
    const byteCharacters = atob(cleaned);
    const byteArrays = [];
    for (let offset = 0; offset < byteCharacters.length; offset += sliceSize) {
      const slice = byteCharacters.slice(offset, offset + sliceSize);
      const byteNumbers = new Array(slice.length);
      for (let i = 0; i < slice.length; i++) {
        byteNumbers[i] = slice.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);
      byteArrays.push(byteArray);
    }
    return new Blob(byteArrays, { type: contentType });
  } catch (e) {
    console.error('Error decoding base64:', e);
    throw new Error('El archivo PDF recibido no es válido (Base64 corrupto).');
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 📬 BUZÓN AUTOTEC (ENVÍO ATÓMICO + DESCARGA DE CONFIRMACIÓN EN PDF)
// ═════════════════════════════════════════════════════════════════════════════

window.buzonConfirmacionesList = [];
const buzonDirectState = {
  xmlFile: null,
  pdfFile: null,
  cfdiMeta: null
};

function mostrarResultadoBuzonFlujo(info) {
  const box = document.getElementById('flow-buzon-result');
  if (!box) return;

  const titleEl = document.getElementById('flow-buzon-res-title');
  const empEl = document.getElementById('flow-buzon-res-empresa');
  const subEl = document.getElementById('flow-buzon-res-sub');
  const dlBtn = document.getElementById('flow-buzon-btn-dl');
  const viewBtn = document.getElementById('flow-buzon-btn-view');

  const folio = info.folio || (state.cfdi && state.cfdi.noFactura) || 'S/F';
  const empresa =
    info.empresaReceptora ||
    (state.cfdi && state.cfdi.nombreReceptor) ||
    'VALOR FARRERA AUTOMOTRIZ S. DE R.L. DE C.V.';

  if (titleEl) {
    titleEl.textContent = `✅ Factura Folio #${folio} Registrada en Buzón Autotec`;
  }
  if (empEl) {
    empEl.textContent = `Razón Social Receptora: ${empresa}`;
  }
  if (subEl) {
    subEl.textContent = info.avisoPortal
      ? `${info.avisoPortal} • Destinatario: ${info.to || 'toyotachiapas30@gmail.com'}`
      : `Confirmación oficial de Sistema Autotec Web (notifica@gfarrera.com.mx)`;
  }

  // Agregar parámetros extra de la factura al PDF si están disponibles
  const extraParams = new URLSearchParams();
  if (state.cfdi) {
    if (state.cfdi.nombreEmisor) extraParams.set('emisor', state.cfdi.nombreEmisor);
    if (state.cfdi.uuid) extraParams.set('uuid', state.cfdi.uuid);
    if (state.cfdi.total) extraParams.set('total', state.cfdi.total);
  }
  const extraQuery = extraParams.toString();
  const appendExtra = url => {
    if (!url) return '#';
    if (!extraQuery) return url;
    return url + (url.includes('?') ? '&' : '?') + extraQuery;
  };

  if (dlBtn) {
    dlBtn.href = appendExtra(info.pdfDownloadUrl);
    dlBtn.setAttribute('download', `Confirmacion-Autotec-Folio-${folio}.pdf`);
  }
  if (viewBtn) {
    viewBtn.href = appendExtra(info.pdfPreviewUrl);
  }

  box.style.display = 'block';
}

async function enviarBuzonDesdeFlujo() {
  const errBox = document.getElementById('err-flow-buzon');
  const errMsg = document.getElementById('err-flow-buzon-msg');
  if (errBox) errBox.style.display = 'none';

  if (!state.xmlFile || !state.pdfFile) {
    if (errBox && errMsg) {
      errMsg.textContent = 'Debes tener cargados los archivos XML y PDF de la factura en el Paso 1.';
      errBox.style.display = 'flex';
    }
    return;
  }

  const nombre = (document.getElementById('flow-buzon-nombre')?.value || 'YONI JAVIER RUIZ DOMINGUEZ').trim();
  const telefono = (document.getElementById('flow-buzon-telefono')?.value || '9616179900').trim();
  const correo = (document.getElementById('flow-buzon-correo')?.value || 'toyotachiapas30@gmail.com').trim();
  const ordenCompra = (document.getElementById('flow-buzon-orden')?.value || '').trim();
  const folio = (state.cfdi && state.cfdi.noFactura) || '';

  setLoading('btn-flow-buzon-send', 'spin-flow-buzon', true);

  try {
    const fd = new FormData();
    fd.append('xml', state.xmlFile);
    fd.append('pdf', state.pdfFile);
    fd.append('nombre', nombre);
    fd.append('telefono', telefono);
    fd.append('correo', correo);
    fd.append('ordenCompra', ordenCompra);
    if (folio) fd.append('folio', folio);

    const res = await fetch('/api/autotec/buzon', {
      method: 'POST',
      body: fd
    });
    const data = await res.json();
    if (!data.ok) {
      throw new Error(data.error || 'No se pudo registrar la factura en el Buzón Autotec.');
    }

    state.buzonOk = true;
    mostrarResultadoBuzonFlujo({
      folio: data.folio || folio,
      empresaReceptora: data.empresaReceptora,
      avisoPortal: data.avisoPortal,
      to: data.confirmacion?.to || correo,
      pdfDownloadUrl: data.pdfDownloadUrl,
      pdfPreviewUrl: data.pdfPreviewUrl
    });
  } catch (err) {
    if (errBox && errMsg) {
      errMsg.textContent = err.message;
      errBox.style.display = 'flex';
    }
  } finally {
    setLoading('btn-flow-buzon-send', 'spin-flow-buzon', false);
  }
}

async function buscarConfirmacionBuzonFlujo(silent = false) {
  const errBox = document.getElementById('err-flow-buzon');
  const errMsg = document.getElementById('err-flow-buzon-msg');
  if (!silent && errBox) errBox.style.display = 'none';

  const folioRaw = (state.cfdi && state.cfdi.noFactura) || '';
  const folio = String(folioRaw).replace(/^[^0-9A-Za-z]+/, '').trim();
  if (!folio) {
    if (!silent && errBox && errMsg) {
      errMsg.textContent = 'No se detectó un Folio en el XML cargado para buscar su confirmación.';
      errBox.style.display = 'flex';
    }
    return;
  }

  const btn = document.getElementById('btn-flow-buzon-check');
  const origText = btn ? btn.innerHTML : '';
  if (!silent && btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳ Buscando en correo...';
  }

  try {
    const res = await fetch(`/api/autotec/confirmaciones?folio=${encodeURIComponent(folio)}`);
    const data = await res.json();
    if (data.ok && Array.isArray(data.items) && data.items.length > 0) {
      const best = data.items.find(m => m.esValorFarrera) || data.items[0];
      mostrarResultadoBuzonFlujo({
        folio: best.folio || folio,
        empresaReceptora: best.empresaReceptora,
        avisoPortal: `Confirmación encontrada en correo (${new Date(best.internalDate).toLocaleString('es-MX')})`,
        to: best.to,
        pdfDownloadUrl: best.pdfDownloadUrl,
        pdfPreviewUrl: best.pdfPreviewUrl
      });
    } else if (!silent && errBox && errMsg) {
      errMsg.textContent = `Aún no se encontró correo de confirmación de notifica@gfarrera.com.mx para el folio "${folio}". Haz clic en "Enviar al Buzón Autotec" para registrarla.`;
      errBox.style.display = 'flex';
    }
  } catch (err) {
    if (!silent && errBox && errMsg) {
      errMsg.textContent = err.message;
      errBox.style.display = 'flex';
    }
  } finally {
    if (!silent && btn) {
      btn.disabled = false;
      btn.innerHTML = origText;
    }
  }
}

// ── Funciones de la Pestaña Dedicada: 📬 Buzón Autotec ───────────────────────
function onBuzonDirectFileChange(type, inputEl) {
  const file = inputEl?.files?.[0];
  if (!file) return;

  if (type === 'xml') {
    buzonDirectState.xmlFile = file;
    const nameEl = document.getElementById('buzon-direct-xml-name');
    if (nameEl) nameEl.textContent = `✅ ${file.name}`;

    // Leer metadatos del XML para mostrarlos al instante
    const reader = new FileReader();
    reader.onload = e => {
      const parsed = parseCFDI(e.target.result);
      buzonDirectState.cfdiMeta = parsed;
      const prevBox = document.getElementById('buzon-direct-xml-preview');
      if (parsed && prevBox) {
        document.getElementById('bz-prev-folio').textContent = parsed.noFactura || 'S/F';
        document.getElementById('bz-prev-receptor').textContent =
          parsed.nombreReceptor || parsed.rfcReceptor || '—';
        document.getElementById('bz-prev-emisor').textContent =
          parsed.nombreEmisor || parsed.rfcEmisor || '—';
        document.getElementById('bz-prev-total').textContent = fmtMonto(parsed.total, parsed.moneda);
        prevBox.style.display = 'block';
      }
    };
    reader.readAsText(file);
  } else if (type === 'pdf') {
    buzonDirectState.pdfFile = file;
    const nameEl = document.getElementById('buzon-direct-pdf-name');
    if (nameEl) nameEl.textContent = `✅ ${file.name}`;
  }
}

async function enviarBuzonDirecto() {
  const errBox = document.getElementById('err-buzon-direct');
  const errMsg = document.getElementById('err-buzon-direct-msg');
  if (errBox) errBox.style.display = 'none';

  if (!buzonDirectState.xmlFile || !buzonDirectState.pdfFile) {
    if (errBox && errMsg) {
      errMsg.textContent = 'Por favor selecciona tanto el archivo XML como el archivo PDF de la factura.';
      errBox.style.display = 'flex';
    }
    return;
  }

  const nombre = (document.getElementById('buzon-direct-nombre')?.value || 'YONI JAVIER RUIZ DOMINGUEZ').trim();
  const telefono = (document.getElementById('buzon-direct-telefono')?.value || '9616179900').trim();
  const correo = (document.getElementById('buzon-direct-correo')?.value || 'toyotachiapas30@gmail.com').trim();
  const ordenCompra = (document.getElementById('buzon-direct-orden')?.value || '').trim();

  setLoading('btn-buzon-direct-send', 'spin-buzon-direct', true);

  try {
    const fd = new FormData();
    fd.append('xml', buzonDirectState.xmlFile);
    fd.append('pdf', buzonDirectState.pdfFile);
    fd.append('nombre', nombre);
    fd.append('telefono', telefono);
    fd.append('correo', correo);
    fd.append('ordenCompra', ordenCompra);

    const res = await fetch('/api/autotec/buzon', {
      method: 'POST',
      body: fd
    });
    const data = await res.json();
    if (!data.ok) {
      throw new Error(data.error || 'Error al registrar la factura en el Buzón Autotec.');
    }

    const resBox = document.getElementById('buzon-direct-result');
    const titleEl = document.getElementById('buzon-direct-res-title');
    const empEl = document.getElementById('buzon-direct-res-empresa');
    const subEl = document.getElementById('buzon-direct-res-sub');
    const dlBtn = document.getElementById('buzon-direct-btn-dl');
    const viewBtn = document.getElementById('buzon-direct-btn-view');

    const folio = data.folio || 'Factura';
    if (titleEl) {
      titleEl.textContent = `✅ Factura Folio #${folio} Registrada Exitosamente en Buzón Autotec`;
    }
    if (empEl) {
      empEl.textContent = `Razón Social Receptora: ${data.empresaReceptora}`;
    }
    if (subEl) {
      subEl.textContent = `${data.avisoPortal} • Confirmación enviada a ${correo}`;
    }

    const extraParams = new URLSearchParams();
    if (data.xmlMeta) {
      if (data.xmlMeta.emisorNombre) extraParams.set('emisor', data.xmlMeta.emisorNombre);
      if (data.xmlMeta.uuid) extraParams.set('uuid', data.xmlMeta.uuid);
      if (data.xmlMeta.total) extraParams.set('total', data.xmlMeta.total);
    }
    const extraQuery = extraParams.toString();
    const appendExtra = url => {
      if (!url) return '#';
      if (!extraQuery) return url;
      return url + (url.includes('?') ? '&' : '?') + extraQuery;
    };

    if (dlBtn) {
      dlBtn.href = appendExtra(data.pdfDownloadUrl);
      dlBtn.setAttribute('download', `Confirmacion-Autotec-Folio-${folio}.pdf`);
    }
    if (viewBtn) {
      viewBtn.href = appendExtra(data.pdfPreviewUrl);
    }

    if (resBox) resBox.style.display = 'block';

    // Refrescar el historial inferior para mostrar la nueva confirmación
    loadBuzonConfirmaciones(true);
  } catch (err) {
    if (errBox && errMsg) {
      errMsg.textContent = err.message;
      errBox.style.display = 'flex';
    }
  } finally {
    setLoading('btn-buzon-direct-send', 'spin-buzon-direct', false);
  }
}

async function loadBuzonConfirmaciones(force = false) {
  const listEl = document.getElementById('buzon-hist-list');
  if (!listEl) return;

  setLoading('btn-buzon-hist-refresh', 'spin-buzon-hist', true);
  if (force || window.buzonConfirmacionesList.length === 0) {
    listEl.innerHTML = `
      <div style="text-align:center; padding:32px; color:#64748b; font-size:13px;">
        ⏳ Consultando confirmaciones oficiales de <code>notifica@gfarrera.com.mx</code> en tu correo...
      </div>
    `;
  }

  try {
    const res = await fetch('/api/autotec/confirmaciones?limit=45');
    const data = await res.json();
    if (!data.ok) {
      throw new Error(data.error || 'No se pudieron cargar las confirmaciones.');
    }
    window.buzonConfirmacionesList = data.items || [];
    renderBuzonConfirmaciones();
  } catch (err) {
    listEl.innerHTML = `
      <div style="text-align:center; padding:28px; color:#dc2626; font-size:13px;">
        ⚠️ Error al cargar confirmaciones: ${err.message}
      </div>
    `;
  } finally {
    setLoading('btn-buzon-hist-refresh', 'spin-buzon-hist', false);
  }
}

function renderBuzonConfirmaciones() {
  const listEl = document.getElementById('buzon-hist-list');
  if (!listEl) return;

  const q = (document.getElementById('buzon-hist-search')?.value || '').trim().toLowerCase();
  let items = window.buzonConfirmacionesList || [];

  if (q) {
    items = items.filter(
      it =>
        String(it.folio || '').toLowerCase().includes(q) ||
        String(it.empresaReceptora || '').toLowerCase().includes(q) ||
        String(it.to || '').toLowerCase().includes(q) ||
        String(it.bodyText || '').toLowerCase().includes(q)
    );
  }

  if (items.length === 0) {
    listEl.innerHTML = `
      <div style="text-align:center; padding:32px; color:#64748b; font-size:13px;">
        📭 No se encontraron confirmaciones de <code>notifica@gfarrera.com.mx</code> con ese criterio.
      </div>
    `;
    return;
  }

  listEl.innerHTML = items
    .map(it => {
      const fechaStr = it.internalDate
        ? new Date(it.internalDate).toLocaleString('es-MX', {
            dateStyle: 'medium',
            timeStyle: 'short'
          })
        : it.date;

      const isValor = it.esValorFarrera;
      const borderColor = isValor ? '#a7f3d0' : '#fde68a';
      const bgBadge = isValor ? '#ecfdf5' : '#fffbeb';
      const colorBadge = isValor ? '#047857' : '#b45309';
      const iconBadge = isValor ? '✅' : '⚠️';

      return `
        <div style="border:1.5px solid ${borderColor}; border-radius:12px; padding:14px 18px; margin-bottom:12px; background:#ffffff; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:14px; box-shadow:0 1px 3px rgba(0,0,0,0.03);">
          <div style="flex:1; min-width:260px;">
            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:6px;">
              <span style="background:#0f172a; color:#fff; font-weight:800; font-size:12.5px; padding:3px 10px; border-radius:6px;">
                FOLIO #${it.folio || 'S/F'}
              </span>
              <span style="background:${bgBadge}; color:${colorBadge}; border:1px solid ${borderColor}; font-weight:700; font-size:12px; padding:3px 10px; border-radius:999px;">
                ${iconBadge} ${it.empresaReceptora}
              </span>
              ${
                it.esReenvio
                  ? `<span style="background:#fef2f2; color:#dc2626; border:1px solid #fecaca; font-size:11px; font-weight:700; padding:2px 8px; border-radius:999px;">REENVÍO</span>`
                  : `<span style="background:#f0fdf4; color:#15803d; font-size:11px; font-weight:700; padding:2px 8px; border-radius:999px;">REGISTRO ORIGINAL</span>`
              }
              <span style="font-size:12px; color:#64748b;">📅 ${fechaStr}</span>
            </div>
            <div style="font-size:12.5px; color:#334155; margin-bottom:4px;">
              ${it.bodyText}
            </div>
            <div style="font-size:11.5px; color:#64748b;">
              📩 <strong>Enviado a:</strong> ${it.to.replace(/</g, '&lt;').replace(/>/g, '&gt;')} • <strong>ID:</strong> <code>${it.id}</code>
            </div>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
            <a href="${it.pdfDownloadUrl}" download="Confirmacion-Autotec-Folio-${it.folio || it.id}.pdf" class="btn btn-primary" style="background:#059669; border-color:#059669; text-decoration:none; font-size:12.5px; padding:8px 14px; font-weight:700; white-space:nowrap;">
              ⬇️ Descargar Confirmación (PDF)
            </a>
            <a href="${it.pdfPreviewUrl}" target="_blank" class="btn btn-outline" style="text-decoration:none; font-size:12.5px; padding:8px 12px; font-weight:700; white-space:nowrap;">
              👁️ Ver PDF
            </a>
          </div>
        </div>
      `;
    })
    .join('');
}
