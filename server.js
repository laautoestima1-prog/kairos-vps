#!/usr/bin/env node
'use strict';
/*
 * KAIROS VPS Server
 * ─────────────────────────────────────────────────────────────────────────────
 * Rutas:
 *   POST /ingest          → recibe corte del PC (token auth) + escritura atómica
 *   GET  /data            → último corte + hash + antiguedadSegundos
 *   GET  /elevenlabs-session → URL firmada (API key queda server-side)
 *   GET  /events          → SSE para El Faro
 *   POST /signal          → transcript/speaking → clasifica → broadcast SSE
 *   GET  /__ping          → health check
 *   GET  /               → sirve cabina-vps.html
 *
 * Variables de entorno (se cargan desde .env en la raíz de KAIROS-SUITE):
 *   VPS_PORT           Puerto (default: 8090)
 *   VPS_BIND           Bind address (default: 0.0.0.0)
 *   UPLOAD_TOKEN       Secreto para autenticar uploads del PC (obligatorio)
 *   ELEVEN_API_KEY     API key de ElevenLabs
 *   ELEVEN_AGENT_ID    Agent ID de ElevenLabs
 *   STALE_THRESHOLD_S  Umbral corte viejo en segundos (default: 7200 = 2 h)
 *   DATA_FILE          Ruta del live-data.json (default: ./data/live-data.json)
 */
const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const { classify } = require('./classify');

// ── .env auto-loader (KAIROS-SUITE/.env) ─────────────────────────────────────
const ENV_PATH = path.join(__dirname, '..', '.env');
if (fs.existsSync(ENV_PATH)) {
  fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/).forEach(line => {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) return;
    const eq = clean.indexOf('=');
    if (eq < 0) return;
    const key = clean.slice(0, eq).trim();
    const val = clean.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && !process.env[key]) process.env[key] = val;
  });
}

// PORT: las nubes gratis (Render, Koyeb, Railway…) inyectan el puerto en
// process.env.PORT. Caemos a VPS_PORT (local/Docker) y luego a 8090.
const PORT              = Number(process.env.PORT || process.env.VPS_PORT) || 8090;
const BIND              = process.env.VPS_BIND                   || '0.0.0.0';
const UPLOAD_TOKEN      = process.env.UPLOAD_TOKEN               || '';
// READ_TOKEN (opcional): si se define, GET /data exige ?k=<token> (o header
// x-read-token). Protege tus métricas de negocio cuando la cabina es pública.
// Si queda vacío → /data abierto (modo local/dev, retrocompatible).
const READ_TOKEN        = process.env.READ_TOKEN                 || '';
const CORS_ORIGIN       = process.env.CORS_ORIGIN               || '*';
const ELEVEN_API_KEY    = process.env.ELEVEN_API_KEY             || '';
const ELEVEN_AGENT_ID   = process.env.ELEVEN_AGENT_ID            || '';
const STALE_THRESHOLD_S = Number(process.env.STALE_THRESHOLD_S)  || 7200;
const DATA_FILE         = process.env.DATA_FILE
  || path.join(__dirname, 'data', 'live-data.json');
const CABINA_HTML       = path.join(__dirname, 'cabina-vps.html');
const FARO_HTML         = path.join(__dirname, 'faro.html');

// Crea el directorio de datos si no existe
const DATA_DIR = path.dirname(DATA_FILE);
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ── CORS ─────────────────────────────────────────────────────────────────────
const CORS = {
  'Access-Control-Allow-Origin':  CORS_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-upload-token, x-read-token',
};

// ── SSE — clientes de El Faro ─────────────────────────────────────────────────
const sseClients = new Set();

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

// ── Debounce para el clasificador ─────────────────────────────────────────────
let debounceT   = null;
let lastSection = null;

// ── Escritura atómica — el lector nunca ve un JSON a medias ─────────────────
function atomicWrite(filePath, content) {
  const tmp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

// ── Leer corte con metadata ───────────────────────────────────────────────────
function leerCorte() {
  if (!fs.existsSync(DATA_FILE)) return null;
  try {
    const raw  = fs.readFileSync(DATA_FILE, 'utf8');
    const data = JSON.parse(raw);
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
    const generadoEn = data.generatedAt || null;
    const corteMs = generadoEn ? new Date(generadoEn).getTime() : 0;
    const antiguedadSegundos = corteMs
      ? Math.floor((Date.now() - corteMs) / 1000)
      : null;
    return {
      ...data,
      _vps: {
        hash,
        generadoEn,
        antiguedadSegundos,
        serverTime: new Date().toISOString(),
        staleThresholdS: STALE_THRESHOLD_S,
      },
    };
  } catch { return null; }
}

// ── Leer cuerpo completo del request ──────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', d => {
      body += d;
      if (body.length > 20 * 1024 * 1024) reject(new Error('body demasiado grande'));
    });
    req.on('end',   () => resolve(body));
    req.on('error', reject);
  });
}

// ── Lectura protegida: si READ_TOKEN está definido, /data exige ?k= o header.
function readOk(req) {
  if (!READ_TOKEN) return true;
  const q  = (req.url || '').split('?')[1] || '';
  const m  = q.match(/(?:^|&)k=([^&]+)/);
  const qk = m ? decodeURIComponent(m[1]) : '';
  const hk = req.headers['x-read-token'] || '';
  return qk === READ_TOKEN || hk === READ_TOKEN;
}

// ── Servidor ──────────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url    = (req.url || '/').split('?')[0];
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  // ── POST /ingest — PC sube el corte cada hora ────────────────────────────
  if (url === '/ingest' && method === 'POST') {
    const token = req.headers['x-upload-token'] || '';
    if (!UPLOAD_TOKEN || token !== UPLOAD_TOKEN) {
      res.writeHead(401, { 'Content-Type': 'application/json', ...CORS });
      res.end(JSON.stringify({ error: 'No autorizado' }));
      return;
    }
    try {
      const body = await readBody(req);
      const data = JSON.parse(body); // valida JSON; lanza si malformado
      if (data.isExample) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS });
        res.end(JSON.stringify({ error: 'Datos de ejemplo rechazados (FUENTE O SILENCIO)' }));
        return;
      }
      atomicWrite(DATA_FILE, body);
      const hash = crypto.createHash('sha256').update(body).digest('hex').slice(0, 8);
      console.log('[ingest]', new Date().toISOString(),
        'hash=' + hash, 'bytes=' + body.length,
        'gen=' + (data.generatedAt || '?'));
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS });
      res.end(JSON.stringify({ ok: true, hash, receivedAt: new Date().toISOString() }));
    } catch (e) {
      console.error('[ingest] Error:', e.message);
      res.writeHead(400, { 'Content-Type': 'application/json', ...CORS });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /data — sirve el último corte con metadata ───────────────────────
  if (url === '/data') {
    if (!readOk(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json', ...CORS });
      res.end(JSON.stringify({ error: 'No autorizado (falta ?k= o header x-read-token)' }));
      return;
    }
    const corte = leerCorte();
    if (!corte) {
      res.writeHead(503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...CORS,
      });
      res.end(JSON.stringify({
        motorOffline: true,
        razon: 'Sin corte disponible. Ejecuta el uploader desde tu PC.',
      }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
    });
    res.end(JSON.stringify(corte));
    return;
  }

  // ── GET /elevenlabs-session — URL firmada (API key queda server-side) ────
  if (url === '/elevenlabs-session') {
    if (!ELEVEN_API_KEY || !ELEVEN_AGENT_ID) {
      res.writeHead(503, { 'Content-Type': 'application/json', ...CORS });
      res.end(JSON.stringify({
        error: 'ELEVEN_API_KEY / ELEVEN_AGENT_ID no configurados. Agrega al .env del VPS.',
      }));
      return;
    }
    try {
      const r = await fetch(
        `https://api.elevenlabs.io/v1/convai/conversation/get_signed_url?agent_id=${ELEVEN_AGENT_ID}`,
        { headers: { 'xi-api-key': ELEVEN_API_KEY } }
      );
      if (!r.ok) {
        const err = await r.text();
        res.writeHead(r.status, { 'Content-Type': 'application/json', ...CORS });
        res.end(JSON.stringify({ error: err }));
        return;
      }
      const { signed_url } = await r.json();
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS });
      res.end(JSON.stringify({ signedUrl: signed_url }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json', ...CORS });
      res.end(JSON.stringify({ error: 'Error contactando ElevenLabs: ' + e.message }));
    }
    return;
  }

  // ── GET /events — SSE para El Faro ───────────────────────────────────────
  if (url === '/events') {
    res.writeHead(200, {
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection':    'keep-alive',
      ...CORS,
    });
    res.write('retry: 2000\n\n');
    res.write(': Faro KAIROS VPS conectado\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // ── POST /signal — transcript/speaking → clasifica → broadcast SSE ───────
  if (url === '/signal' && method === 'POST') {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      try {
        const { transcript, speaking } = JSON.parse(body || '{}');

        if (speaking !== undefined) {
          broadcast('speaking', { value: !!speaking });
          broadcast('autonomy',  { nivel: speaking ? 'green' : 'yellow' });
        }

        if (transcript) {
          clearTimeout(debounceT);
          debounceT = setTimeout(() => {
            const sec = classify(transcript);
            if (sec && sec !== lastSection) {
              lastSection = sec;
              broadcast('focus', { section: sec });
            }
          }, 1000);
        }

        res.writeHead(204, CORS);
        res.end();
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // ── GET /__ping — health check ────────────────────────────────────────────
  if (url === '/__ping') {
    const corte = leerCorte();
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS });
    res.end(JSON.stringify({
      ok:                  true,
      plugin:              'kairos-vps',
      port:                PORT,
      elevenlabs:          !!ELEVEN_AGENT_ID,
      uploadTokenOk:       !!UPLOAD_TOKEN,
      sseClients:          sseClients.size,
      corteDisponible:     !!corte,
      antiguedadSegundos:  corte?._vps?.antiguedadSegundos ?? null,
      hash:                corte?._vps?.hash ?? null,
      generadoEn:          corte?._vps?.generadoEn ?? null,
    }));
    return;
  }

  // ── GET /faro — El Faro (voz + datos vivos, sin ElevenLabs) ─────────────
  if (url === '/faro') {
    try {
      const html = fs.readFileSync(FARO_HTML);
      res.writeHead(200, {
        'Content-Type':  'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      });
      res.end(html);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('faro.html no encontrado — verifica que el archivo exista en ' + __dirname + '\n');
    }
    return;
  }

  // ── GET / — sirve la cabina ───────────────────────────────────────────────
  try {
    const html = fs.readFileSync(CABINA_HTML);
    res.writeHead(200, {
      'Content-Type':  'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end(html);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('cabina-vps.html no encontrado en ' + __dirname + '\n' +
            'Verifica que el archivo exista o revisa la ruta CABINA_HTML.');
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE')
    console.error('\n  [X] Puerto ' + PORT + ' en uso. Cambia VPS_PORT en .env.\n');
  else
    console.error(e);
  process.exit(1);
});

// Solo arranca el servidor cuando se ejecuta directamente (no cuando lo requieren los tests)
if (require.main === module) {
  const eleven = ELEVEN_AGENT_ID
    ? '✓  agent=' + ELEVEN_AGENT_ID.slice(0, 10) + '…'
    : '⚠  Configura ELEVEN_API_KEY y ELEVEN_AGENT_ID en .env';
  const tok = UPLOAD_TOKEN
    ? '✓  configurado'
    : '⚠  UPLOAD_TOKEN vacío — /ingest rechazará todo';

  server.listen(PORT, BIND, () => {
    console.log('\n  ╔══════════════════════════════════════════════════════╗');
    console.log('  ║  KAIROS VPS Server                                  ║');
    console.log('  ╚══════════════════════════════════════════════════════╝');
    console.log('  Cabina      →  http://' + BIND + ':' + PORT + '/');
    console.log('  Datos       →  GET  /data');
    console.log('  Ingest      →  POST /ingest  [x-upload-token]  ' + tok);
    console.log('  Faro SSE    →  GET  /events');
    console.log('  ElevenLabs  →  ' + eleven);
    console.log('  Stale       →  >' + STALE_THRESHOLD_S + 's  (' + Math.round(STALE_THRESHOLD_S / 60) + ' min)');
    console.log('  Archivo     →  ' + DATA_FILE);
    console.log();
  });
}

module.exports = { classify, atomicWrite, leerCorte };
