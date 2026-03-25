'use strict';

const gulp = require('gulp');
const path = require('path');
const fs   = require('fs');
const ffmpeg = require('fluent-ffmpeg');

// Config — all values read from env and validated
const INPUT_DIR  = path.resolve(process.env.INPUT_DIR  || '/app/input');
const OUTPUT_DIR = path.resolve(process.env.OUTPUT_DIR || '/app/output');

const CRF          = clampInt(process.env.CRF, 0, 51, 23);          // 0=lossless → 51=worst; practical range 18–28
const MAX_WIDTH    = clampInt(process.env.MAX_WIDTH, 64, 7680, 1920); // never upscales narrower videos
const AUDIO_BITRATE = sanitizeAudioBitrate(process.env.AUDIO_BITRATE || '128k');
const ENCODE_PRESET = sanitizePreset(process.env.ENCODE_PRESET || 'medium');
const CONCURRENCY  = clampInt(process.env.CONCURRENCY, 1, 16, 2);   // rule of thumb: 1 per 2 CPU cores

// Helpers

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function sanitizeAudioBitrate(value) {
  return /^\d{2,3}k$/.test(value) ? value : '128k';
}

// Whitelist prevents flag injection via ENCODE_PRESET env var.
function sanitizePreset(value) {
  const ALLOWED = [
    'ultrafast', 'superfast', 'veryfast', 'faster',
    'fast', 'medium', 'slow', 'slower', 'veryslow',
  ];
  return ALLOWED.includes(value) ? value : 'slow';
}

// Rejects paths that escape allowedDir (e.g. "../../etc/passwd").
function assertSafePath(filePath, allowedDir) {
  const resolved = path.resolve(filePath);
  const base     = path.resolve(allowedDir);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Path traversal attempt blocked: "${filePath}"`);
  }
  return resolved;
}

function validateFilename(filename) {
  const base = path.basename(filename);
  // \p{L}\p{N} = Unicode letters & digits (acentos, ñ, etc.)
  if (!/^[\p{L}\p{N}_\-. ]+\.mp4$/iu.test(base)) {
    throw new Error(`Unsafe filename rejected: "${base}"`);
  }
  return base;
}

// fluent-ffmpeg uses execFile() internally — args never go through a shell.

function optimizeVideo(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .videoCodec('libx264')
      .audioCodec('aac')
      .audioBitrate(AUDIO_BITRATE)
      // -2 keeps height divisible by 2 (libx264 requirement); never upscales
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

function mb(bytes) {
  return (bytes / 1024 / 1024).toFixed(2);
}

function separator() {
  console.log('─'.repeat(50));
}

// Runs tasks capped at `limit` concurrent promises.
async function runConcurrent(tasks, limit) {
  const executing = new Set();
  for (const task of tasks) {
    const p = Promise.resolve().then(task).finally(() => executing.delete(p));
    executing.add(p);
    if (executing.size >= limit) await Promise.race(executing);
  }
  return Promise.allSettled([...executing]);
}

// Tasks

gulp.task('optimize', async () => {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const files = fs.readdirSync(INPUT_DIR).filter(f => /\.mp4$/i.test(f));

  if (files.length === 0) {
    console.log('No se encontraron archivos .mp4 en input/');
    return;
  }

  console.log(`\nOptimizando ${files.length} archivo(s)…`);
  console.log(`CRF=${CRF}  preset=${ENCODE_PRESET}  max-width=${MAX_WIDTH}px  audio=${AUDIO_BITRATE}  concurrency=${CONCURRENCY}\n`);

  let totalBefore = 0; // safe to accumulate — JS is single-threaded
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

// sourceDir = INPUT_DIR for originals, OUTPUT_DIR for already-optimized videos.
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

gulp.task('thumbnail', () => runThumbnailFor(INPUT_DIR));
gulp.task('thumbnail-from-output', () => runThumbnailFor(OUTPUT_DIR)); // thumbnails of already-optimized videos
gulp.task('all', gulp.series('optimize', 'thumbnail-from-output'));
gulp.task('default', gulp.series('optimize'));
