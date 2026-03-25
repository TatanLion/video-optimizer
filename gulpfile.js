'use strict';

const gulp = require('gulp');
const path = require('path');
const fs   = require('fs');
const ffmpeg = require('fluent-ffmpeg');

// ─────────────────────────────────────────────────────────────────────────────
// Configuration — read from environment, validated and clamped to safe ranges
// ─────────────────────────────────────────────────────────────────────────────
const INPUT_DIR  = path.resolve(process.env.INPUT_DIR  || '/app/input');
const OUTPUT_DIR = path.resolve(process.env.OUTPUT_DIR || '/app/output');

// CRF: 0 = lossless, 51 = worst quality. 18–28 is the practical range.
const CRF = clampInt(process.env.CRF, 0, 51, 23);

// Maximum output width in pixels. Videos narrower than this are NOT upscaled.
const MAX_WIDTH = clampInt(process.env.MAX_WIDTH, 64, 7680, 1920);

// Audio bitrate (e.g. "128k", "192k")
const AUDIO_BITRATE = sanitizeAudioBitrate(process.env.AUDIO_BITRATE || '128k');

// ffmpeg speed/compression trade-off preset
const ENCODE_PRESET = sanitizePreset(process.env.ENCODE_PRESET || 'medium');

// Number of files to process simultaneously.
// Rule of thumb: 1 per 2 CPU cores available to the container.
const CONCURRENCY = clampInt(process.env.CONCURRENCY, 1, 16, 2);

// ─────────────────────────────────────────────────────────────────────────────
// Security helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Clamp an env integer to [min, max]; return fallback if not a valid number. */
function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** Only accept well-formed audio bitrate strings like "128k" / "192k". */
function sanitizeAudioBitrate(value) {
  return /^\d{2,3}k$/.test(value) ? value : '128k';
}

/** Only accept known ffmpeg preset names — prevents arbitrary flag injection. */
function sanitizePreset(value) {
  const ALLOWED = [
    'ultrafast', 'superfast', 'veryfast', 'faster',
    'fast', 'medium', 'slow', 'slower', 'veryslow',
  ];
  return ALLOWED.includes(value) ? value : 'slow';
}

/**
 * Assert that `filePath` resolves to a location inside `allowedDir`.
 * Prevents path-traversal attacks (e.g. filenames containing "../../etc/passwd").
 */
function assertSafePath(filePath, allowedDir) {
  const resolved = path.resolve(filePath);
  const base     = path.resolve(allowedDir);
  // Must be the base itself, or a direct descendant
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Path traversal attempt blocked: "${filePath}"`);
  }
  return resolved;
}

/**
 * Validate that a filename is a safe .mp4 file.
 * Allows: letters, numbers, spaces, dots, dashes, underscores.
 * Rejects: path separators, null bytes, shell metacharacters.
 */
function validateFilename(filename) {
  const base = path.basename(filename);
  // \p{L} cubre letras Unicode (acentos, ñ, ü, etc.), \p{N} cubre dígitos Unicode
  if (!/^[\p{L}\p{N}_\-. ]+\.mp4$/iu.test(base)) {
    throw new Error(`Unsafe filename rejected: "${base}"`);
  }
  return base;
}

// ─────────────────────────────────────────────────────────────────────────────
// Core processing — fluent-ffmpeg uses execFile() internally, not exec(),
// so arguments are never passed through a shell (no injection risk).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Optimize a single .mp4 file:
 *  - Re-encode H.264 with configurable CRF and preset
 *  - Downscale if wider than MAX_WIDTH (never upscale)
 *  - AAC audio at configured bitrate
 *  - Strip all metadata (privacy)
 *  - Enable fast-start for progressive web playback
 */
function optimizeVideo(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .videoCodec('libx264')
      .audioCodec('aac')
      .audioBitrate(AUDIO_BITRATE)
      // scale=w:-2:force_original_aspect_ratio=decrease
      //   → only downscales if wider than MAX_WIDTH, preserves aspect ratio
      //   → -2 ensures height is divisible by 2 (required by libx264)
      .videoFilters(`scale=${MAX_WIDTH}:-2:force_original_aspect_ratio=decrease`)
      .outputOptions([
        `-crf ${CRF}`,
        `-preset ${ENCODE_PRESET}`,
        '-threads 0',           // Use all available CPU threads (0 = auto)
        '-movflags +faststart', // Enables progressive streaming in browsers
        '-map_metadata -1',     // Strip all metadata (GPS, device info, etc.)
        '-pix_fmt yuv420p',     // Maximum decoder compatibility
      ])
      .on('start', () => {
        process.stdout.write(`  [encoding] ${path.basename(inputPath)}\n`);
      })
      .on('progress', ({ percent }) => {
        if (percent != null) {
          process.stdout.write(`\r  [progress] ${Math.round(percent).toString().padStart(3)}%`);
        }
      })
      .on('end', () => {
        process.stdout.write('\n');
        resolve();
      })
      .on('error', (err) => {
        process.stdout.write('\n');
        reject(err);
      })
      .save(outputPath);
  });
}

/**
 * Extract a single thumbnail (.jpg) at 10% of the video's duration.
 */
function extractThumbnail(inputPath, outputDir) {
  const thumbName = path.basename(inputPath, '.mp4') + '.jpg';
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .screenshots({
        count: 1,
        timemarks: ['10%'],
        filename: thumbName,
        folder: outputDir,
        size: '640x?',
      })
      .on('end', () => {
        console.log(`  Thumbnail guardado: ${thumbName}`);
        resolve();
      })
      .on('error', reject);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────────────────────────────

function mb(bytes) {
  return (bytes / 1024 / 1024).toFixed(2);
}

function separator() {
  console.log('─'.repeat(50));
}

/**
 * Run async tasks with a max concurrency limit.
 * Prevents spawning too many ffmpeg processes simultaneously.
 */
async function runConcurrent(tasks, limit) {
  const executing = new Set();
  for (const task of tasks) {
    const p = Promise.resolve().then(task).finally(() => executing.delete(p));
    executing.add(p);
    if (executing.size >= limit) await Promise.race(executing);
  }
  return Promise.allSettled([...executing]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Gulp tasks
// ─────────────────────────────────────────────────────────────────────────────

/**
 * optimize — Re-encodes every .mp4 in INPUT_DIR and writes to OUTPUT_DIR.
 */
gulp.task('optimize', async () => {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const files = fs.readdirSync(INPUT_DIR).filter(f => /\.mp4$/i.test(f));

  if (files.length === 0) {
    console.log('No se encontraron archivos .mp4 en input/');
    return;
  }

  console.log(`\nOptimizando ${files.length} archivo(s)…`);
  console.log(`CRF=${CRF}  preset=${ENCODE_PRESET}  max-width=${MAX_WIDTH}px  audio=${AUDIO_BITRATE}  concurrency=${CONCURRENCY}\n`);

  // Shared counters — tasks update these atomically (JS is single-threaded)
  let totalBefore = 0;
  let totalAfter  = 0;

  const tasks = files.map((file, i) => async () => {
    const safeName   = validateFilename(file);
    const inputPath  = assertSafePath(path.join(INPUT_DIR,  safeName), INPUT_DIR);
    const outputPath = assertSafePath(path.join(OUTPUT_DIR, safeName), OUTPUT_DIR);

    const sizeBefore = fs.statSync(inputPath).size;
    console.log(`[${i + 1}/${files.length}] ${safeName}  (${mb(sizeBefore)} MB)`);

    try {
      await optimizeVideo(inputPath, outputPath);
    } catch (err) {
      throw new Error(`[${safeName}] ${err.message}`);
    }

    const sizeAfter = fs.statSync(outputPath).size;
    const pct       = (((sizeBefore - sizeAfter) / sizeBefore) * 100).toFixed(1);
    const arrow     = sizeAfter < sizeBefore ? '↓' : '↑';
    console.log(`  Resultado: ${mb(sizeBefore)} MB → ${mb(sizeAfter)} MB  ${arrow} ${pct}%`);

    totalBefore += sizeBefore;
    totalAfter  += sizeAfter;
  });

  const results = await runConcurrent(tasks, CONCURRENCY);
  const failed  = results.filter(r => r.status === 'rejected');
  if (failed.length > 0) {
    failed.forEach(r => console.error(`  ✗ ${r.reason.message || r.reason}`));
  }

  separator();
  const totalPct = totalBefore > 0
    ? (((totalBefore - totalAfter) / totalBefore) * 100).toFixed(1)
    : '0.0';
  console.log(`Total: ${mb(totalBefore)} MB → ${mb(totalAfter)} MB  (${totalPct}% reducción)`);
  console.log(`Output: ${OUTPUT_DIR}\n`);

  if (failed.length > 0) {
    throw new Error(`${failed.length} archivo(s) fallaron durante la optimización`);
  }
});

/**
 * runThumbnailFor — Lógica compartida de extracción de thumbnails.
 * Pasar OUTPUT_DIR para generar thumbnails de los videos ya optimizados.
 */
async function runThumbnailFor(sourceDir) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const files = fs.readdirSync(sourceDir).filter(f => /\.mp4$/i.test(f));

  if (files.length === 0) {
    console.log(`No se encontraron archivos .mp4 en ${path.basename(sourceDir)}/`);
    return;
  }

  console.log(`\nGenerando thumbnails para ${files.length} archivo(s) desde ${path.basename(sourceDir)}/  concurrency=${CONCURRENCY}…\n`);

  const tasks = files.map((file) => async () => {
    const safeName  = validateFilename(file);
    const inputPath = assertSafePath(path.join(sourceDir, safeName), sourceDir);
    try {
      await extractThumbnail(inputPath, OUTPUT_DIR);
    } catch (err) {
      throw new Error(`[${safeName}] ${err.message}`);
    }
  });

  const results = await runConcurrent(tasks, CONCURRENCY);
  const failed  = results.filter(r => r.status === 'rejected');
  if (failed.length > 0) {
    failed.forEach(r => console.error(`  ✗ ${r.reason.message || r.reason}`));
    throw new Error(`${failed.length} thumbnail(s) fallaron`);
  }

  console.log(`\nThumbnails guardados en: ${OUTPUT_DIR}\n`);
}

/**
 * thumbnail — Extrae previews .jpg de cada .mp4 en INPUT_DIR (videos originales).
 */
gulp.task('thumbnail', () => runThumbnailFor(INPUT_DIR));

/**
 * thumbnail-from-output — Extrae previews .jpg de los videos ya optimizados en OUTPUT_DIR.
 */
gulp.task('thumbnail-from-output', () => runThumbnailFor(OUTPUT_DIR));

/**
 * all — Optimiza los videos y luego extrae thumbnails del output ya procesado.
 */
gulp.task('all', gulp.series('optimize', 'thumbnail-from-output'));

/**
 * default — Alias for optimize.
 */
gulp.task('default', gulp.series('optimize'));
