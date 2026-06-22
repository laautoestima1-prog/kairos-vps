# KAIROS VPS — Guía de despliegue

Sistema de voz + visual de Kairos corriendo en un VPS. Dos agentes, una sola
fuente: Kairos habla los datos, el Faro mueve la pantalla al mismo tiempo.

---

## Arquitectura en tres capas

```
PC de Jose (cada hora)
  ├── Motor Agéntico (localhost:8081)
  │     └── /__live-data  →  JSON con métricas reales
  └── lanzador/uploader.js
        └── POST /ingest  →  VPS con token de autenticación

VPS (corre siempre)
  └── vps/server.js  (Docker)
        ├── POST /ingest      → escritura atómica → live-data.json
        ├── GET  /data        → JSON + hash + antiguedadSegundos
        ├── GET  /elevenlabs-session → URL firmada (API key server-side)
        ├── GET  /events      → SSE para El Faro
        ├── POST /signal      → clasifica transcript + broadcast SSE
        └── GET  /            → sirve cabina-vps.html

Navegador de Jose
  └── cabina-vps.html
        ├── Carga /data al iniciar → renderiza tiles y paneles
        ├── ElevenLabs SDK → /elevenlabs-session → habla con Kairos
        └── SSE desde /events → El Faro mueve el foco
```

---

## Requisitos

- **PC**: Node.js ≥ 18, Motor Agéntico corriendo en `localhost:8081`
- **VPS**: Docker + Docker Compose (o Node.js ≥ 18 sin Docker)
- **ElevenLabs**: agente `agent_1001kvhcs9x1efp82gry4zwpcaw2` publicado (🔴 un clic de Jose)

---

## Paso 1 — Configurar el .env

En `KAIROS-SUITE/` crea o edita `.env` (parte del archivo ya existe):

```env
# ElevenLabs (ya existía)
ELEVEN_API_KEY=xi_...
ELEVEN_AGENT_ID=agent_1001kvhcs9x1efp82gry4zwpcaw2

# VPS
VPS_URL=https://tu-vps.example.com   # URL pública del VPS
UPLOAD_TOKEN=genera_uno_con_openssl_rand_hex_32

# Cadencia (opcional, default 60 min)
CADENCIA_MIN=60
STALE_THRESHOLD_S=7200
```

---

## Paso 2 — Desplegar el VPS con Docker

Desde la raíz de KAIROS-SUITE:

```bash
# Construir la imagen
docker compose -f vps/docker-compose.yml --env-file .env build

# Levantar el servidor
docker compose -f vps/docker-compose.yml --env-file .env up -d

# Ver logs en vivo
docker compose -f vps/docker-compose.yml logs -f

# Health check
curl https://tu-vps.example.com/__ping
```

El JSON del health check devuelve:
```json
{
  "ok": true,
  "corteDisponible": false,   ← false hasta que el uploader suba el primer corte
  "antiguedadSegundos": null,
  "hash": null
}
```

### Sin Docker (VPS con Node.js directo)

```bash
# En el VPS, desde la raíz de KAIROS-SUITE:
VPS_BIND=0.0.0.0 node vps/server.js
```

---

## Paso 3 — Instalar la tarea programada en tu PC

Doble clic en `lanzador/instalar-tarea-vps.cmd` (lee la cadencia de `.env`).

O desde PowerShell:
```powershell
.\lanzador\instalar-tarea-vps.cmd
```

Verificar que la tarea quedó instalada:
```powershell
schtasks /query /tn "KAIROS-Uploader" /fo list
```

Correr manualmente (prueba de conectividad):
```powershell
schtasks /run /tn "KAIROS-Uploader"
# O directamente:
node lanzador/uploader.js
```

Con `--dry-run` lee el Motor pero NO sube al VPS:
```bash
node lanzador/uploader.js --dry-run
```

---

## Paso 4 — Publicar el agente en ElevenLabs (🔴 solo Jose)

1. Entra a [elevenlabs.io/app/conversational-ai](https://elevenlabs.io/app/conversational-ai)
2. Abre el agente `Voz de Kairos`
3. Clic en **Publicar**

El widget de la cabina necesita el agente publicado.

---

## Paso 5 — Abrir la cabina

Navega a `https://tu-vps.example.com/` y haz clic en **Hablar con Kairos**.

---

## Cambiar la cadencia del uploader

Edita `CADENCIA_MIN` en `.env` y reinstala la tarea:
```powershell
.\lanzador\instalar-tarea-vps.cmd
```

La tarea es idempotente: si ya existía, la reemplaza con la nueva cadencia.

---

## Cambiar el umbral de "corte viejo"

Edita `STALE_THRESHOLD_S` en `.env` (en segundos). Kairos declarará antigüedad
si `antiguedadSegundos > STALE_THRESHOLD_S`. El VPS lo lee al arrancar.

Para que tome efecto sin reiniciar Docker:
```bash
docker compose -f vps/docker-compose.yml --env-file .env restart
```

---

## Tests de determinismo

```bash
# Verifica: misma transcripción → misma sección, siempre
node tests/test-clasificador.js

# Verifica: mismos datos del Motor → mismo JSON, byte a byte
node tests/test-metricas-determinismo.js
```

Ambos deben terminar con ✅. Sin esas pruebas, el determinismo no está probado.

---

## Check de aceptación

| Criterio | Cómo verificar |
|----------|----------------|
| Hablo → oigo cifra real + hora del corte | Preguntar "¿cuánto he gastado?" |
| Hablo → veo el foco moverse al tile correcto | Preguntar "¿qué modelo usé más?" |
| Motor apagado → Kairos dice "El Motor está apagado" | Apagar Motor, preguntar algo |
| Corte viejo → Kairos declara antigüedad | Esperar > STALE_THRESHOLD_S sin subir corte |
| Cero cifras inventadas | [NO LEÍDO] para lo que no existe en el dato |
| Determinismo | `node tests/test-clasificador.js` y `test-metricas-determinismo.js` pasan |

---

## Estructura de archivos

```
KAIROS-SUITE/
├── .env                          ← Config local (NUNCA a git)
├── .env.example                  ← Template con todas las variables
├── vps/
│   ├── server.js                 ← Servidor VPS (Node built-ins, sin deps)
│   ├── classify.js               ← Clasificador determinista (reglas puras)
│   ├── cabina-vps.html           ← Cabina dinámica (carga /data en JS)
│   ├── Dockerfile                ← Imagen Node 20-alpine reproducible
│   ├── docker-compose.yml        ← Orquestación + volumen persistente
│   ├── .env.example              ← Variables específicas del VPS
│   └── README.md                 ← Esta guía
├── lanzador/
│   ├── uploader.js               ← PC → VPS, sube el corte cada hora
│   └── instalar-tarea-vps.cmd   ← Instala Windows Task Scheduler
└── tests/
    ├── test-clasificador.js      ← Test de determinismo del Faro
    └── test-metricas-determinismo.js ← Test de determinismo del sensor
```

---

## Seguridad

- **UPLOAD_TOKEN**: nunca en el código, solo en `.env`. Genera uno fuerte: `openssl rand -hex 32`
- **ELEVEN_API_KEY**: queda en el servidor VPS. La cabina obtiene una URL firmada de corta duración a través de `/elevenlabs-session`. Nunca se expone al cliente.
- El VPS corre como usuario sin root (`node:20-alpine` + `USER node`).
- CORS abierto (`*`) porque la cabina es una UI personal, no un API público de negocio.

---

## Solución de problemas

| Síntoma | Causa probable | Solución |
|---------|---------------|----------|
| `/data` devuelve `motorOffline: true` | No se ha subido ningún corte | Corre `node lanzador/uploader.js` |
| Kairos dice "El Motor está apagado" | Motor no responde en `MOTOR_URL` | Enciende el Motor Agéntico |
| Widget no conecta | Agente en borrador | Publicar en ElevenLabs (🔴 Jose) |
| Faro no se mueve | Faro OFFLINE en el chip | Verificar que `/events` responde |
| Corte con hash diferente cada vez | Motor cambia `generatedAt` entre llamadas | Normal si el Motor regenera en cada llamada |
