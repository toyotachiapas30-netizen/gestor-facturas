const http = require('http');
const https = require('https');
http.globalAgent.keepAlive = false;
https.globalAgent.keepAlive = false;

const fs = require('fs');
require('dotenv').config();
const express = require('express');
const path = require('path');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3001; 

app.use(cors());

// ── Puente Inverso para Buzón Farrera (Puerto 443 estándar para Muse en la nube) ──
const { getBridgeConfig, saveBridgeConfig, handleBuzonProxy } = require('./utils/buzon-bridge');

app.get('/buzon', async (req, res) => {
  if (req.query.directo === '1') {
    const bridge = await getBridgeConfig(true);
    if (bridge && bridge.url) {
      return res.redirect(`${bridge.url}/buzonfecg.aspx`);
    }
  }
  return res.redirect('/buzonfecg.aspx');
});

app.use((req, res, next) => {
  const p = req.path;
  if (
    p === '/buzonfecg.aspx' ||
    p === '/ScriptResource.axd' ||
    p === '/WebResource.axd' ||
    p === '/jsUpdateProgress.js' ||
    p.startsWith('/App_Themes/') ||
    p.startsWith('/Scripts/')
  ) {
    return handleBuzonProxy(req, res);
  }
  next();
});

app.use(express.json({ limit: '50mb' }));

// Endpoints para registrar y consultar el puente de la PC Windows de la oficina
app.post('/api/buzon-bridge/register', async (req, res) => {
  const { url, hostname, key } = req.body || {};
  if (key !== 'toyota2026') {
    return res.status(403).json({ ok: false, error: 'Clave inválida' });
  }
  if (!url) {
    return res.status(400).json({ ok: false, error: 'Falta URL del túnel' });
  }
  const saved = await saveBridgeConfig({ url, hostname });
  return res.json({ ok: true, bridge: saved });
});

app.get('/api/buzon-bridge/status', async (req, res) => {
  const bridge = await getBridgeConfig(true);
  return res.json({ ok: true, bridge });
});

// Ruta de diagnóstico para verificar que el servidor responde
app.get('/debug-servidor', (req, res) => {
  res.json({ status: 'OK', puerto: PORT, folder: __dirname });
});
app.get('/ping', (req, res) => {
  res.send('pong');
});

// ── Token de sesión para Gestor ──
const GESTOR_SESSION_TOKEN = 'gestor_2026_toyota_secure_session';

function getGestorToken(req) {
  const cookies = req.headers.cookie || '';
  const found = cookies.split(';').map(c => c.trim()).find(c => c.startsWith('gestor_session='));
  return found ? decodeURIComponent(found.split('=')[1]) : null;
}

function gestorAuth(req, res, next) {
  const p = req.path;
  
  // Si la ruta es para Takata (vista o API), permitir continuar (Takata tiene su propio login y middleware takataApiAuth)
  if (p.startsWith('/takata') || p.startsWith('/api/takata')) {
    return next();
  }
  
  // Recursos permitidos sin iniciar sesión
  const allowed = [
    '/login.html', 
    '/styles.css', 
    '/hero_bg.jpg', 
    '/toyota-chiapas.png', 
    '/farrera-poniente.png', 
    '/api/auth/login',
    '/api/auth/users',
    '/api/drive/callback',
    '/api/buzon-bridge/register',
    '/api/buzon-bridge/status',
    '/Instalar_Puente_Buzon_Farrera_Windows.bat',
    '/buzon',
    '/buzonfecg.aspx'
  ];
  
  if (allowed.includes(p) || p === '/login') {
    return next();
  }
  
  const token = getGestorToken(req);
  if (token === GESTOR_SESSION_TOKEN) {
    return next();
  }
  
  if (p.startsWith('/api/') || req.headers['accept']?.includes('application/json')) {
    return res.status(401).json({ error: 'No autorizado. Inicia sesión.' });
  }
  
  res.redirect('/login.html');
}

let vercelInitPromise = null;
app.use(async (req, res, next) => {
  if (process.env.VERCEL && !vercelInitPromise) {
    vercelInitPromise = (async () => {
      try {
        const { restoreTokensFromDatabase } = require('./routes/drive');
        await restoreTokensFromDatabase();
      } catch (e) {}
      try {
        const { restoreDatabaseFromDrive } = require('./routes/gastos');
        await restoreDatabaseFromDrive();
      } catch (e) {}
      try {
        const { restoreTokensFromDatabase } = require('./routes/drive');
        await restoreTokensFromDatabase();
      } catch (e) {}
    })();
  }
  if (vercelInitPromise) {
    const isAuthOrStatic =
      req.path === '/login.html' ||
      req.path === '/api/auth/login' ||
      req.path === '/api/mail/estatus' ||
      req.path === '/api/mail/estado' ||
      req.path.startsWith('/api/mail/correo/') ||
      req.path.endsWith('.png') ||
      req.path.endsWith('.jpg') ||
      req.path.endsWith('.css');
    if (isAuthOrStatic) {
      await Promise.race([vercelInitPromise, new Promise(r => setTimeout(r, 400))]);
    } else {
      await Promise.race([vercelInitPromise, new Promise(r => setTimeout(r, 6000))]);
    }
  }
  next();
});

// Aplicar middleware de autenticación antes de servir archivos estáticos
app.use(gestorAuth);

// Servir archivos estáticos de forma estándar
app.use(express.static(path.join(__dirname, 'public')));

// ── Token de sesión para Takata ──
const TAKATA_SESSION_TOKEN = 'takata_2026_toyota_secure_session';
const TAKATA_READONLY_TOKEN = 'takata_readonly_session_token';

function getTakataToken(req) {
  const cookies = req.headers.cookie || '';
  const found = cookies.split(';').map(c => c.trim()).find(c => c.startsWith('takata_session='));
  return found ? decodeURIComponent(found.split('=')[1]) : null;
}

function takataAuth(req, res, next) {
  if (req.path === '/login.html' || req.path === '/login') {
    return next();
  }

  const token = getTakataToken(req);
  if (token === TAKATA_SESSION_TOKEN || token === TAKATA_READONLY_TOKEN) {
    return next();
  }

  if (req.path.endsWith('.json') || req.headers['accept']?.includes('application/json')) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  
  res.redirect('/takata/login.html');
}

app.post('/takata/login', (req, res) => {
  const { usuario, clave } = req.body || {};
  if (usuario === 'takata' && clave === 'toyota2026') {
    res.setHeader('Set-Cookie', [
      `takata_session=${TAKATA_SESSION_TOKEN}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800`,
      `takata_role=admin; Path=/; SameSite=Strict; Max-Age=604800`
    ]);
    res.json({ ok: true, role: 'admin' });
  } else if (usuario === 'visor' && clave === 'toyota2026') {
    res.setHeader('Set-Cookie', [
      `takata_session=${TAKATA_READONLY_TOKEN}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800`,
      `takata_role=readonly; Path=/; SameSite=Strict; Max-Age=604800`
    ]);
    res.json({ ok: true, role: 'readonly' });
  } else {
    res.status(401).json({ error: 'Credenciales inválidas' });
  }
});

app.use('/takata', takataAuth, express.static(path.join(__dirname, 'seguimiento-takata')));

function takataApiAuth(req, res, next) {
  if (req.path === '/login' || req.path === '/logout') return next();
  const token = getTakataToken(req);
  if (!token || (token !== TAKATA_SESSION_TOKEN && token !== TAKATA_READONLY_TOKEN)) {
    return res.status(401).json({ error: 'No autorizado. Inicia sesión en /takata/' });
  }
  
  // Bloquear métodos de escritura si es visor
  if (token === TAKATA_READONLY_TOKEN && req.method !== 'GET') {
    return res.status(403).json({ error: 'Usuario de solo lectura. No tienes permisos para modificar.' });
  }
  
  return next();
}

// ── Conexión con admin.toyoter.com (KPIs | Seguimientos -> Control de Pagos) ──
const DO_SUPABASE_URL = 'https://ihwucfdwjnguwjxncwdw.supabase.co';
const DO_SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imlod3VjZmR3am5ndXdqeG5jd2R3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk0NzY4MzQsImV4cCI6MjA5NTA1MjgzNH0.A2ND8DKBDGQ6ymhUDs_x6qZtcStoUDyk_0akG2hVD7Q';

function normalizeEmp(val) {
  return String(val || '').replace(/^EMP-/i, '').trim().toUpperCase();
}

function isGenericName(name) {
  if (!name) return true;
  const clean = String(name).trim();
  if (!clean) return true;
  return /^(asociado(\s+toyota)?|colaborador|empleado|usuario|sin\s+nombre)\b/i.test(clean);
}

const DEFAULT_CONTROL_PAGOS_USERS = [
  { employeeNumber: '9997', fullName: 'YONI JAVIER RUIZ DOMINGUEZ', role: 'admin', canUploadExcel: true, canEditTracking: true },
  { employeeNumber: '14482', fullName: 'ADRIANA LISSET RAMÍREZ CANCINO', role: 'staff', canUploadExcel: false, canEditTracking: true },
  { employeeNumber: '1', fullName: 'Yoni Ruiz (Admin)', role: 'admin', canUploadExcel: true, canEditTracking: true },
  { employeeNumber: '10589', fullName: 'VERONICA GOMEZ CALIMALLOR', role: 'admin', canUploadExcel: true, canEditTracking: true },
  { employeeNumber: '17396', fullName: 'DENNISSE DEL CARMEN GARCÍA LÓPEZ', role: 'admin', canUploadExcel: true, canEditTracking: true },
  { employeeNumber: '12809', fullName: 'ALBERTO ANGEL RUIZ RUIZ', role: 'admin', canUploadExcel: true, canEditTracking: true }
];

function getLocalControlPagosUsers() {
  try {
    const { getDB } = require('./routes/gastos');
    const db = getDB();
    const row = db.prepare('SELECT valor FROM bandeja_config WHERE clave = ?').get('control_pagos_users');
    if (row && row.valor) {
      const parsed = JSON.parse(row.valor);
      if (Array.isArray(parsed.users)) return parsed.users;
    }
  } catch (e) {}
  return [];
}

function saveLocalControlPagosUsers(users) {
  try {
    const { getDB, triggerDriveBackup } = require('./routes/gastos');
    const db = getDB();
    const payload = { users: Array.isArray(users) ? users : [], updated_at: new Date().toISOString() };
    db.prepare(
      "INSERT OR REPLACE INTO bandeja_config (clave, valor, updated_at) VALUES (?, ?, datetime('now','localtime'))"
    ).run('control_pagos_users', JSON.stringify(payload));
    if (typeof triggerDriveBackup === 'function') triggerDriveBackup();
  } catch (e) {}
}

function parseSharedToyoterUsersCookie(req) {
  try {
    const cookies = (req && req.headers && req.headers.cookie) || '';
    const found = cookies.split(';').map(c => c.trim()).find(c => c.startsWith('toyoter_cp_users='));
    if (!found) return [];
    const raw = decodeURIComponent(found.split('=').slice(1).join('='));
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

async function resolveControlPagosAssociate(empInput, req = null) {
  const target = normalizeEmp(empInput);
  if (!target) return null;

  const assocMap = new Map();
  const authorizedMap = new Map();

  const applyUsersList = (usersList) => {
    if (!Array.isArray(usersList)) return;
    for (const u of usersList) {
      const emp = normalizeEmp(u.employeeNumber || u.numEmpleado);
      if (!emp) continue;
      const dirInfo = assocMap.get(emp);
      const bestName = (dirInfo && dirInfo.fullName) || (!isGenericName(u.fullName) ? u.fullName : `Asociado #${emp}`);
      const accesoOriente = u.canUploadExcel !== undefined ? !!u.canUploadExcel : true;
      const accesoPoniente = u.canEditTracking !== undefined ? !!u.canEditTracking : true;

      if (!accesoOriente && !accesoPoniente) {
        authorizedMap.delete(emp);
        continue;
      }

      let gestorRole = 'admin';
      if (accesoOriente && accesoPoniente) {
        gestorRole = 'admin';
      } else if (accesoOriente) {
        gestorRole = 'oriente';
      } else if (accesoPoniente) {
        gestorRole = 'poniente';
      }

      authorizedMap.set(emp, {
        employeeNumber: emp,
        fullName: bestName,
        gestorRole,
        accesoOriente,
        accesoPoniente
      });
    }
  };

  // 0. Usuarios base autorizados por defecto
  applyUsersList(DEFAULT_CONTROL_PAGOS_USERS);

  // 1. Lista sincronizada localmente / Google Drive (bandeja_config: control_pagos_users)
  const localUsers = getLocalControlPagosUsers();
  if (localUsers.length > 0) {
    applyUsersList(localUsers);
  }

  // 2. Cookie compartida .toyoter.com (toyoter_cp_users)
  const cookieUsers = parseSharedToyoterUsersCookie(req);
  if (cookieUsers.length > 0) {
    applyUsersList(cookieUsers);
  }

  // Si ya está resuelto localmente (ej. 9997 o 14482), usar timeout ultrarrápido (450ms) hacia Supabase; si no, 1500ms
  const supaTimeoutMs = authorizedMap.has(target) ? 450 : 1500;

  let rows = [];
  try {
    const url = `${DO_SUPABASE_URL}/rest/v1/taller_citas?folio=in.(__KPI_USERS_control-pagos__,__DO_SYSTEM_USERS__,__DO_ASSOCIATES_DIRECTORY__)&fecha_cita=eq.2099-12-31&select=folio,datos_recepcion`;
    const r = await fetch(url, {
      headers: {
        apikey: DO_SUPABASE_KEY,
        Authorization: `Bearer ${DO_SUPABASE_KEY}`,
        'Cache-Control': 'no-cache'
      },
      signal: AbortSignal.timeout(supaTimeoutMs)
    });
    if (r.ok) {
      const data = await r.json();
      if (Array.isArray(data)) rows = data;
    }
  } catch (e) {}

  if (rows.length > 0) {
    const dirRow = rows.find(x => x.folio === '__DO_ASSOCIATES_DIRECTORY__');
    if (Array.isArray(dirRow?.datos_recepcion?.associates)) {
      for (const a of dirRow.datos_recepcion.associates) {
        const emp = normalizeEmp(a.numEmpleado || a.employeeNumber);
        const nombre = String(a.nombreCompleto || a.fullName || a.nombre || '').trim();
        if (emp && nombre && !isGenericName(nombre)) {
          assocMap.set(emp, { fullName: nombre, puesto: a.puesto || '', sucursal: a.sucursal || '' });
        }
      }
    }

    const sysRow = rows.find(x => x.folio === '__DO_SYSTEM_USERS__');
    if (Array.isArray(sysRow?.datos_recepcion?.users)) {
      for (const su of sysRow.datos_recepcion.users) {
        const emp = normalizeEmp(su.numEmpleado || su.username);
        if (!emp) continue;
        const perms = Array.isArray(su.permissions) ? su.permissions : [];
        const isAdmin = su.role === 'admin' || perms.includes('*');
        if (isAdmin || perms.includes('permisos-kpis')) {
          const dirInfo = assocMap.get(emp);
          authorizedMap.set(emp, {
            employeeNumber: emp,
            fullName: (dirInfo && dirInfo.fullName) || su.nombre || `Asociado #${emp}`,
            gestorRole: 'admin',
            accesoOriente: true,
            accesoPoniente: true
          });
        }
      }
    }

    const kpiRow = rows.find(x => x.folio === '__KPI_USERS_control-pagos__');
    if (Array.isArray(kpiRow?.datos_recepcion?.users)) {
      applyUsersList(kpiRow.datos_recepcion.users);
    }

    if (localUsers.length > 0) applyUsersList(localUsers);
    if (cookieUsers.length > 0) applyUsersList(cookieUsers);
  }

  return authorizedMap.get(target) || null;
}

// ── Endpoint de sincronización de usuarios desde admin.toyoter.com ──
app.get('/api/auth/users', async (req, res) => {
  try {
    let remoteUsers = [];
    try {
      const url = `${DO_SUPABASE_URL}/rest/v1/taller_citas?folio=eq.__KPI_USERS_control-pagos__&fecha_cita=eq.2099-12-31&select=datos_recepcion`;
      const r = await fetch(url, {
        headers: { apikey: DO_SUPABASE_KEY, Authorization: `Bearer ${DO_SUPABASE_KEY}`, 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(1500)
      });
      if (r.ok) {
        const rows = await r.json();
        if (Array.isArray(rows) && rows[0]?.datos_recepcion?.users) {
          remoteUsers = rows[0].datos_recepcion.users;
        }
      }
    } catch (e) {}
    const localUsers = getLocalControlPagosUsers();
    const merged = new Map();
    for (const u of [...DEFAULT_CONTROL_PAGOS_USERS, ...remoteUsers, ...localUsers]) {
      const emp = normalizeEmp(u && (u.employeeNumber || u.numEmpleado));
      if (emp) merged.set(emp, u);
    }
    return res.json({ ok: true, users: Array.from(merged.values()) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/auth/users', async (req, res) => {
  try {
    const { users } = req.body || {};
    if (!Array.isArray(users)) {
      return res.status(400).json({ ok: false, error: 'Lista de usuarios inválida' });
    }
    saveLocalControlPagosUsers(users);
    const payload = { users, updated_at: new Date().toISOString() };
    fetch(`${DO_SUPABASE_URL}/rest/v1/taller_citas?folio=eq.__KPI_USERS_control-pagos__&fecha_cita=eq.2099-12-31`, {
      method: 'PATCH',
      headers: {
        apikey: DO_SUPABASE_KEY,
        Authorization: `Bearer ${DO_SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal'
      },
      body: JSON.stringify({ datos_recepcion: payload }),
      signal: AbortSignal.timeout(1500)
    }).catch(() => {});
    return res.json({ ok: true, count: users.length });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Rutas de Autenticación del Gestor ────────────────────────
app.post('/api/auth/login', async (req, res) => {
  try {
    const { numEmpleado, usuario, clave, aiSessionToken } = req.body || {};
    const candidate = (numEmpleado || usuario || '').trim();
    const lowerUser = candidate.toLowerCase();

    // 0. Acceso directo de Auditoría IA (Muse) mediante JWT de sesión o llave ty_ai_...
    if (aiSessionToken || lowerUser.startsWith('ty_ai_')) {
      try {
        const headers = { 'X-Toyoter-Project': 'control-pagos' };
        if (aiSessionToken) headers.Authorization = `Bearer ${aiSessionToken}`;
        else headers['X-Toyoter-AI-Key'] = lowerUser;
        const shieldRes = await fetch('https://admin.toyoter.com/api/toyoter-auth?action=session&project=control-pagos', {
          method: 'GET',
          headers
        });
        const shieldJson = await shieldRes.json().catch(() => ({}));
        if (shieldRes.ok && shieldJson && shieldJson.ok && shieldJson.user) {
          res.setHeader('Set-Cookie', [
            `gestor_session=${GESTOR_SESSION_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=7200`,
            `gestor_role=admin; Path=/; SameSite=Lax; Max-Age=7200`,
            `gestor_emp=9997; Path=/; SameSite=Lax; Max-Age=7200`,
            `gestor_name=${encodeURIComponent(shieldJson.user.nombreCompleto || 'Auditoría Muse IA')}; Path=/; SameSite=Lax; Max-Age=7200`
          ]);
          return res.json({
            ok: true,
            role: 'admin',
            user: {
              employeeNumber: '9997',
              fullName: shieldJson.user.nombreCompleto || 'Auditoría Muse IA',
              role: 'admin',
              accesoOriente: true,
              accesoPoniente: true
            }
          });
        }
      } catch (e) {}
    }

    // 1. Acceso de respaldo con usuario y contraseña tradicional
    if (clave === 'toyota2026' && (lowerUser === 'admin' || lowerUser === 'oriente' || lowerUser === 'poniente')) {
      const labelMap = { admin: 'Administrador General', oriente: 'Sucursal Oriente', poniente: 'Sucursal Poniente' };
      res.setHeader('Set-Cookie', [
        `gestor_session=${GESTOR_SESSION_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=7200`,
        `gestor_role=${lowerUser}; Path=/; SameSite=Lax; Max-Age=7200`,
        `gestor_emp=${encodeURIComponent(lowerUser.toUpperCase())}; Path=/; SameSite=Lax; Max-Age=7200`,
        `gestor_name=${encodeURIComponent(labelMap[lowerUser])}; Path=/; SameSite=Lax; Max-Age=7200`
      ]);
      return res.json({
        ok: true,
        role: lowerUser,
        user: { employeeNumber: lowerUser.toUpperCase(), fullName: labelMap[lowerUser], role: lowerUser }
      });
    }

    // 2. Acceso directo por Número de Empleado desde admin.toyoter.com (KPIs | Seguimientos)
    if (candidate) {
      const assoc = await resolveControlPagosAssociate(candidate, req);
      if (assoc) {
        res.setHeader('Set-Cookie', [
          `gestor_session=${GESTOR_SESSION_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=7200`,
          `gestor_role=${assoc.gestorRole}; Path=/; SameSite=Lax; Max-Age=7200`,
          `gestor_emp=${encodeURIComponent(assoc.employeeNumber)}; Path=/; SameSite=Lax; Max-Age=7200`,
          `gestor_name=${encodeURIComponent(assoc.fullName)}; Path=/; SameSite=Lax; Max-Age=7200`
        ]);
        return res.json({
          ok: true,
          role: assoc.gestorRole,
          user: {
            employeeNumber: assoc.employeeNumber,
            fullName: assoc.fullName,
            role: assoc.gestorRole,
            accesoOriente: assoc.accesoOriente,
            accesoPoniente: assoc.accesoPoniente
          }
        });
      }
    }

    return res.status(401).json({
      ok: false,
      error: 'Número de empleado sin acceso autorizado en admin.toyoter.com (KPIs | Seguimientos → Control de Pagos).'
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', [
    'gestor_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    'gestor_role=; Path=/; SameSite=Lax; Max-Age=0',
    'gestor_emp=; Path=/; SameSite=Lax; Max-Age=0',
    'gestor_name=; Path=/; SameSite=Lax; Max-Age=0'
  ]);
  res.json({ ok: true });
});

app.get('/api/auth/me', async (req, res) => {
  const token = getGestorToken(req);
  if (token !== GESTOR_SESSION_TOKEN) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  
  const cookies = req.headers.cookie || '';
  const parseCookie = name => {
    const found = cookies.split(';').map(c => c.trim()).find(c => c.startsWith(`${name}=`));
    return found ? decodeURIComponent(found.split('=')[1]) : '';
  };

  let role = parseCookie('gestor_role') || 'admin';
  const emp = parseCookie('gestor_emp') || '';
  let fullName = parseCookie('gestor_name') || '';

  // Revalidación en tiempo real contra admin.toyoter.com si entró con Número de Empleado
  if (emp && !['ADMIN', 'ORIENTE', 'PONIENTE'].includes(emp.toUpperCase())) {
    try {
      const liveAssoc = await resolveControlPagosAssociate(emp, req);
      if (!liveAssoc) {
        res.setHeader('Set-Cookie', [
          'gestor_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
          'gestor_role=; Path=/; SameSite=Lax; Max-Age=0',
          'gestor_emp=; Path=/; SameSite=Lax; Max-Age=0',
          'gestor_name=; Path=/; SameSite=Lax; Max-Age=0'
        ]);
        return res.status(401).json({ error: 'Acceso revocado desde admin.toyoter.com', revoked: true });
      }
      role = liveAssoc.gestorRole;
      fullName = liveAssoc.fullName;
      res.setHeader('Set-Cookie', [
        `gestor_role=${role}; Path=/; SameSite=Lax; Max-Age=7200`,
        `gestor_name=${encodeURIComponent(fullName)}; Path=/; SameSite=Lax; Max-Age=7200`
      ]);
    } catch (e) {}
  }

  res.json({
    ok: true,
    role,
    user: {
      employeeNumber: emp,
      fullName,
      role
    }
  });
});

// ── Rutas ─────────────────────────────────────────────────
app.use('/api/sat',     require('./routes/sat'));
app.use('/api/drive',   require('./routes/drive').router);
app.use('/api/sheets',  require('./routes/sheets'));
app.use('/api/autotec', require('./routes/autotec-buzon'));
app.use('/api/portal',  require('./routes/autotec-portal'));
app.use('/api/mail',    require('./routes/mail'));
app.use('/api/gastos',  require('./routes/gastos').router);
app.use('/api/takata',  takataApiAuth, require('./routes/takata')); // ← Protegida

// ── Fallback para el Frontend ──────────────────────────────
app.get('*', (req, res) => {
  const index = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(index)) {
    res.sendFile(index);
  } else {
    res.status(404).send('Frontend no encontrado en el servidor.');
  }
});

async function startServer() {
  // Abrir el puerto de inmediato para evitar timeouts en el balanceador de Render
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n✅ SERVIDOR ACTUALIZADO`);
    console.log(`🚀 Corriendo en puerto: ${PORT}`);
  });
  server.keepAliveTimeout = 120000;
  server.headersTimeout = 125000;

  // 1. Restaurar base de datos SQLite desde Google Drive
  try {
    const { restoreDatabaseFromDrive } = require('./routes/gastos');
    await restoreDatabaseFromDrive();
  } catch (err) {
    console.error('⚠️ Error al restaurar base de datos desde Google Drive:', err.message);
  }

  // 2. Restaurar tokens de Google desde la base de datos
  try {
    const { restoreTokensFromDatabase } = require('./routes/drive');
    await restoreTokensFromDatabase();
  } catch (err) {
    console.error('⚠️ Error al iniciar restauración de tokens:', err.message);
  }

  // 2.5 Sincronizar con la Hoja Maestra de Google Sheets en la carpeta Antigravity
  try {
    const { getDB } = require('./routes/gastos');
    const { syncAllToMasterSheet } = require('./utils/sheets-db');
    syncAllToMasterSheet(getDB()).catch(() => {});
  } catch (err) {}

  // 3. Auto-Ping Keep-Alive externo cada 9 minutos para evitar reposo en Render
  const publicUrl = process.env.RENDER_EXTERNAL_URL || 'https://gestor-facturas-hrwq.onrender.com';
  setInterval(() => {
    fetch(`${publicUrl}/ping`).catch(() => {});
  }, 9 * 60 * 1000);
}

if (!process.env.VERCEL) {
  startServer();
}

module.exports = app;

// ── Manejadores de Apagado Seguro (Graceful Shutdown) ──────
async function handleShutdown(signal) {
  console.log(`\n🛑 Servidor recibiendo señal ${signal}. Guardando respaldo final en Google Drive...`);
  try {
    const { backupDatabaseToDrive } = require('./routes/gastos');
    await backupDatabaseToDrive();
    console.log('✅ Respaldo final completado.');
  } catch (e) {
    console.error('⚠️ Error en respaldo final:', e.message);
  }
  process.exit(0);
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));
