# Optimizador de Videos con Docker, ffmpeg y Gulp

Pipeline de optimización de videos `.mp4` usando **ffmpeg** + **Gulp** dentro de un contenedor **Docker**. Todo corre dentro del contenedor — no se requiere Node.js ni ffmpeg instalados localmente.

**Qué hace:**
- Re-encode H.264 con calidad configurable (CRF)
- Downscale automático si el video supera el ancho máximo (nunca upscale)
- Strip de metadatos (GPS, información del dispositivo, privacidad)
- Fast-start para streaming web progresivo
- Extracción de thumbnails `.jpg` desde los videos ya optimizados
- Reporte de reducción de tamaño por archivo y total

**Reducción de tamaño esperada:** 50–80% según configuración (ver [Perfiles recomendados](#perfiles-recomendados)).

---

## Requisitos

- [Docker](https://www.docker.com/get-started) (≥ 24.x) con el plugin Compose v2

---

## Estructura del proyecto

```
optimize-videos/
├── Dockerfile            ← imagen basada en node:20-alpine + ffmpeg
├── .dockerignore         ← excluye input/, output/ y node_modules del build
├── docker-compose.yml    ← servicios: optimizer, thumbnail, all
├── gulpfile.js           ← lógica de encoding y thumbnails
├── package.json
├── package-lock.json     ← dependencias fijadas (reproducibilidad)
├── .env.example          ← copia a .env y personaliza
├── .gitignore
├── input/                ← coloca aquí los .mp4 originales
└── output/               ← videos optimizados y thumbnails
```

---

## Inicio rápido

### 1. Configurar el entorno

```bash
# Windows
copy .env.example .env

# macOS / Linux
cp .env.example .env
```

Edita `.env` con tus valores. Ver [Configuración](#configuración-env) más abajo.

### 2. Construir la imagen

```bash
docker compose build
```

> Solo necesitas repetir este paso si modificas `Dockerfile`, `package.json` o `gulpfile.js`.

### 3. Colocar videos en `input/`

Copia los archivos `.mp4` que quieras optimizar en la carpeta `input/`. Se aceptan nombres con espacios, acentos y caracteres especiales (`vídeo_final.mp4`, `año-2024.mp4`, etc.).

### 4. Ejecutar

```bash
# Solo optimizar videos
docker compose run --rm optimizer

# Solo generar thumbnails (desde los originales en input/)
docker compose run --rm thumbnail

# Optimizar y luego generar thumbnails de los videos ya comprimidos
docker compose run --rm all
```

Los resultados aparecerán en `output/`. Los archivos originales en `input/` **nunca se modifican** (montaje read-only).

---

## Configuración (`.env`)

| Variable | Default | Descripción |
|---|---|---|
| `CRF` | `23` | Calidad de video. Rango 0–51. Menor = mejor calidad, mayor tamaño. |
| `MAX_WIDTH` | `1920` | Ancho máximo en px. Videos más angostos no se tocan. |
| `AUDIO_BITRATE` | `128k` | Bitrate de audio AAC (`96k`, `128k`, `192k`, `256k`). |
| `ENCODE_PRESET` | `medium` | Velocidad vs. compresión. Ver tabla de presets. |
| `CONCURRENCY` | `2` | Videos procesados en paralelo. |

### Presets de encoding

| Preset | Velocidad | Resultado |
|---|---|---|
| `ultrafast` | Muy rápido | Archivo más grande |
| `veryfast` | Rápido | — |
| `medium` | Moderado | Buen balance ✓ |
| `slow` | Lento | Mejor compresión |
| `veryslow` | Muy lento | Máxima compresión |

> El preset no afecta la calidad visual si el CRF es el mismo — solo determina cuánto tiempo tarda el encoder en alcanzar ese nivel de compresión.

---

## Perfiles recomendados

### Máxima compresión (WhatsApp, redes sociales, compartir por web)
```env
CRF=26
MAX_WIDTH=1280
AUDIO_BITRATE=96k
ENCODE_PRESET=slow
CONCURRENCY=2
```
Reducción esperada: **~65–80%**. Videos de celular (4K/1080p) quedan en 720p con excelente relación calidad/tamaño.

### Balance óptimo (archivo web, streaming, uso general)
```env
CRF=23
MAX_WIDTH=1920
AUDIO_BITRATE=128k
ENCODE_PRESET=medium
CONCURRENCY=2
```
Reducción esperada: **~50–65%**. Buen punto de partida para la mayoría de casos.

### Alta calidad (archivo, distribución sin pérdida notable)
```env
CRF=18
MAX_WIDTH=1920
AUDIO_BITRATE=192k
ENCODE_PRESET=slow
CONCURRENCY=1
```
Reducción esperada: **~20–35%**. Calidad prácticamente indistinguible del original.

### Referencia rápida de CRF

| CRF | Calidad visual | Tamaño relativo |
|---|---|---|
| `18` | Excelente (máster) | Grande |
| `23` | Muy buena (estándar web) | Medio |
| `26` | Buena (compartir) | Pequeño |
| `28–30` | Aceptable (límite recomendado) | Muy pequeño |

> Por encima de CRF 28 el pixelado empieza a ser visible en movimiento.

### Tuning de concurrencia

| Escenario | Recomendación |
|---|---|
| Muchos videos pequeños | `CONCURRENCY=4`, `ENCODE_PRESET=medium` |
| Pocos videos grandes | `CONCURRENCY=1`, `ENCODE_PRESET=slow` |
| Menor tiempo posible | `CONCURRENCY=4`, `ENCODE_PRESET=veryfast` |
| Menor tamaño posible | `CONCURRENCY=1`, `ENCODE_PRESET=veryslow` |

> Si subes `CONCURRENCY` por encima de 2, verifica que los límites de CPU en `docker-compose.yml` sean suficientes (`cpus: "4.0"` en el servicio correspondiente).

---

## Seguridad

- El contenedor corre con usuario sin privilegios (`videouser`) — nunca como root.
- `input/` se monta en modo **read-only** — los originales no pueden ser modificados.
- Sin acceso a red (`network_mode: none`) — el contenedor no realiza llamadas externas.
- Nombres de archivo validados con regex Unicode antes de procesarse (previene path traversal).
- Variables de entorno validadas y limitadas a rangos seguros (previene injection en flags de ffmpeg).
- ffmpeg se invoca vía `execFile` (fluent-ffmpeg), nunca a través de una shell.
- Recursos limitados por servicio (`deploy.resources.limits`) para evitar saturar el host.

---

## Limitaciones conocidas

- Solo procesa archivos `.mp4`. Otros formatos deben convertirse primero (`.mov`, `.mkv`, `.avi`).
- No procesa subdirectorios dentro de `input/` — todos los `.mp4` deben estar en el nivel raíz.
- El codec de salida es siempre H.264 + AAC.
