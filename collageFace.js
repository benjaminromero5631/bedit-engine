// Detección de posición de la cara para el formato "Talking head + collage de
// imágenes": decide si el collage va arriba o abajo según dónde cae la cara en
// el encuadre final, en vez de elegirlo al azar. 100% local (sin API de pago,
// sin internet en tiempo de ejecución): usa un detector chico (tiny face
// detector) que corre en CPU vía WASM. Si no detecta nada con confianza, no
// falla: devuelve null y el que llama se queda con la elección al azar normal.
// Aislado a propósito del resto de Format 2 (no toca collageRender.js ni
// collageSelect.js); solo expone una función de decisión.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { run } from './media.js';

const MODELS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'models');
const DET_W = 270, DET_H = 480; // chico y en 9:16 (misma proporción del video final), solo para detectar rápido
const SAMPLES = 5;
const MIN_HITS = 2;

let readyPromise = null;
async function ensureReady() {
  if (!readyPromise) {
    readyPromise = (async () => {
      const tf = await import('@tensorflow/tfjs');
      const wasm = await import('@tensorflow/tfjs-backend-wasm');
      const wasmPkg = fileURLToPath(import.meta.resolve('@tensorflow/tfjs-backend-wasm/package.json'));
      wasm.setWasmPaths(path.join(path.dirname(wasmPkg), 'dist') + path.sep);
      await tf.setBackend('wasm');
      await tf.ready();
      const faceapi = await import('@vladmandic/face-api/dist/face-api.node-wasm.js');
      const Canvas = createCanvas(1, 1).constructor;
      faceapi.env.monkeyPatch({ Canvas, Image: (await import('@napi-rs/canvas')).Image, ImageData: (await import('@napi-rs/canvas')).ImageData, createCanvasElement: () => createCanvas(1, 1) });
      await faceapi.nets.tinyFaceDetector.loadFromDisk(MODELS_DIR);
      return faceapi;
    })();
  }
  return readyPromise;
}

/** Recorta un fotograma igual que el render final (cover + centrado) para que la posición detectada coincida con el video de salida. */
async function grabCroppedFrame(input, info, t, outFile) {
  const base = Math.max(DET_W / info.width, DET_H / info.height);
  const w0 = Math.round(info.width * base / 2) * 2, h0 = Math.round(info.height * base / 2) * 2;
  const x = Math.round((w0 - DET_W) / 2), y = Math.round((h0 - DET_H) / 2);
  await run('ffmpeg', ['-y', '-v', 'error', '-nostats', '-ss', String(t), '-i', input, '-frames:v', '1',
    '-vf', `scale=${w0}:${h0},crop=${DET_W}:${DET_H}:${x}:${y}`, '-q:v', '4', outFile]);
}

/**
 * Muestrea unos fotogramas del video, detecta la cara en cada uno y devuelve
 * 'arriba' o 'abajo' (posición del collage, en el lado contrario a la cara), o
 * null si no hay suficiente confianza (el que llama debe usar su valor por defecto).
 */
export async function detectFacePosition({ input, info }) {
  try {
    const faceapi = await ensureReady();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'collage-face-'));
    const centers = [];
    try {
      for (let i = 0; i < SAMPLES; i++) {
        const t = info.duration * (0.15 + (0.7 * i) / (SAMPLES - 1));
        const file = path.join(dir, `f${i}_${crypto.randomBytes(3).toString('hex')}.jpg`);
        try {
          await grabCroppedFrame(input, info, t, file);
          const img = await loadImage(file);
          const cv = createCanvas(DET_W, DET_H);
          cv.getContext('2d').drawImage(img, 0, 0, DET_W, DET_H);
          const detections = await faceapi.detectAllFaces(cv, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 }));
          if (detections.length) {
            const best = detections.reduce((a, b) => (b.score > a.score ? b : a));
            centers.push((best.box.y + best.box.height / 2) / DET_H);
          }
        } catch { /* un fotograma fallido no debe tumbar el resto */ }
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
    if (centers.length < MIN_HITS) return null;
    centers.sort((a, b) => a - b);
    const median = centers[Math.floor(centers.length / 2)];
    if (median < 0.48) return 'abajo'; // la cara está arriba del encuadre -> collage abajo
    if (median > 0.52) return 'arriba'; // la cara está abajo del encuadre -> collage arriba
    return null; // cara centrada: no hay un lado claramente mejor, se deja la elección por defecto
  } catch {
    return null; // cualquier falla (modelo, ffmpeg, etc.) nunca debe romper la creación del borrador
  }
}
