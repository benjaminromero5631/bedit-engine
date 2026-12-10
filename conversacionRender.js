// Render de cada clip del formato "Conversación": completamente aparte de render.js
// (Talking Head) y de collageRender.js. No comparte almacenamiento ni cola con esos.
//
// El insumo es un tramo del video ya limpio (clean.mp4, cortes de silencio ya aplicados,
// sin subtítulos ni zoom todavía), así que acá no hay que volver a aplicar cortes: solo se
// recorta el tramo marcado, se le pone encima el subtítulo coloreado por persona y un zoom
// suave con tope (nunca lo suficiente como para que alguien quede fuera de cuadro).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { PRESET } from './core/config.js';
import { drawOverlay } from './core/draw.js';
import { mulberry32 } from './core/plan.js';
import { registerFonts } from './fonts.js';
import { probe, run, lowPriority } from './media.js';

const FPS = 30;
const W = PRESET.output.width, H = PRESET.output.height;
const f4 = (x) => Number(x).toFixed(5);

// Zoom propio de Conversación: mucho más suave que el de Talking Head (scaleMax 1.10-1.17),
// para que el zoom nunca saque del cuadro a ninguna de las dos personas en un plano de dos.
const ZOOM = { everySecMin: 3.5, everySecMax: 5.5, scaleMin: 1.02, scaleMax: 1.06, fastSec: 0.22, slowSec: 0.4 };

function generateClipZooms(duration, seed) {
  if (!duration || duration < 3) return [];
  const rng = mulberry32(seed);
  const ev = [];
  let cur = 1, lastEnd = 0, lastStart = -Infinity;
  let t = 1.2 + rng();
  while (t < duration - 1.0) {
    const lower = Number.isFinite(lastStart) ? lastStart + ZOOM.everySecMin : 1.0;
    const upper = Number.isFinite(lastStart) ? lastStart + ZOOM.everySecMax : Math.max(lower, 3.0);
    let s = Math.max(lower, Math.min(upper, t));
    s = Math.max(s, lastEnd + 0.2, lower);
    if (s > duration - 0.8) break;
    const fast = rng() < 0.5;
    const dur = fast ? ZOOM.fastSec : ZOOM.slowSec;
    const to = cur === 1 ? ZOOM.scaleMin + rng() * (ZOOM.scaleMax - ZOOM.scaleMin) : 1;
    ev.push({ t0: s, t1: s + dur, from: cur, to, ease: fast ? 'out' : 'inout' });
    cur = to; lastEnd = s + dur; lastStart = s;
    t = s + ZOOM.everySecMin + rng() * (ZOOM.everySecMax - ZOOM.everySecMin);
  }
  if (cur !== 1 && duration - lastEnd > 1.0) {
    const s = Math.min(lastEnd + 0.5, duration - 0.8);
    ev.push({ t0: s, t1: s + ZOOM.slowSec, from: cur, to: 1, ease: 'inout' });
  }
  return ev;
}

function zoomExpr(events) {
  if (!events.length) return '1';
  const terms = events.map((e) => {
    const d = e.t1 - e.t0, dz = f4(e.to - e.from);
    const p = `(t-${f4(e.t0)})/${f4(d)}`;
    const k = e.ease === 'out' ? `(1-pow(1-${p},3))` : `(0.5-0.5*cos(PI*${p}))`;
    return `if(lt(t,${f4(e.t0)}),0,if(lt(t,${f4(e.t1)}),${dz}*${k},${dz}))`;
  });
  return `(1+${terms.join('+')})`;
}

/**
 * Renderiza un clip de Conversación.
 * - cleanPath: ruta a clean.mp4 (el video ya sin silencios de esta fuente).
 * - outPath: dónde queda el resultado final.
 * - start/end: tramo (en segundos, mismo eje de tiempo que clean.mp4) a usar.
 * - phrases: subtítulos ya en tiempo relativo al clip (0 = inicio del clip), con
 *   `fill` por frase (color del hablante, o `null` para no mostrar subtítulo ahí).
 */
export async function renderConversationClip({ cleanPath, outPath, start, end, phrases, seed = 1, onProgress, signal }) {
  registerFonts();
  const duration = Math.max(0, end - start);
  if (duration < 0.2) throw new Error('El clip es demasiado corto');
  const info = await probe(cleanPath);
  const base = Math.max(W / info.width, H / info.height);
  const W0 = info.width * base, H0 = info.height * base;
  const zoomEvents = generateClipZooms(duration, seed);
  const z = zoomExpr(zoomEvents);
  const frames = Math.round(duration * FPS);

  const tmp = path.join(path.dirname(outPath), `.tmp-${crypto.randomBytes(4).toString('hex')}.mp4`);
  const graph = [
    `[0:v]trim=start=${f4(start)}:end=${f4(end)},setpts=PTS-STARTPTS,fps=${FPS},`
    + `scale=w='trunc(${f4(W0)}*${z}/2)*2':h='trunc(${f4(H0)}*${z}/2)*2':eval=frame:flags=bicubic,`
    + `crop=${W}:${H}:'(trunc(${f4(W0)}*${z}/2)*2-${W})/2':'(trunc(${f4(H0)}*${z}/2)*2-${H})/2',format=yuv420p[vz]`,
    `[vz][1:v]overlay=0:0:format=auto:eof_action=repeat,format=yuv420p[vout]`,
    `[0:a]atrim=start=${f4(start)}:end=${f4(end)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo[aout]`,
  ].join(';');

  const args = [
    '-y', '-v', 'error', '-nostats', '-progress', 'pipe:1',
    '-i', cleanPath,
    '-thread_queue_size', '64', '-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', `${W}x${H}`, '-framerate', String(FPS), '-i', 'pipe:0',
    '-filter_complex', graph,
    '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', process.env.X264_PRESET || 'slow', '-crf', process.env.X264_CRF || '17',
    '-profile:v', 'high', '-level', '4.2', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-g', '60',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
    '-t', f4(duration), '-movflags', '+faststart', tmp,
  ];
  const [c0, a0] = lowPriority('ffmpeg', args);
  const ff = spawn(c0, a0, { stdio: ['pipe', 'pipe', 'pipe'] });
  const abort = () => ff.kill('SIGTERM');
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  let err = '';
  ff.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
  ff.stdout.on('data', (d) => {
    const m = String(d).match(/out_time_us=(\d+)/g);
    if (m) onProgress?.(Math.min(1, Number(m[m.length - 1].split('=')[1]) / 1e6 / duration));
  });
  const done = new Promise((res, rej) => {
    ff.on('error', rej);
    ff.on('close', (c) => (c === 0 && !signal?.aborted ? res() : rej(Object.assign(new Error(signal?.aborted ? 'Render cancelado' : `ffmpeg falló (${c})\n${err}`), { name: signal?.aborted ? 'AbortError' : 'Error' }))));
  });
  done.catch(() => {});

  const cv = createCanvas(W, H);
  const g = cv.getContext('2d');
  const blank = Buffer.alloc(W * H * 4);
  let lastSig = null, lastBuf = blank;
  let stdinErr = null;
  ff.stdin.on('error', (e) => { stdinErr = e; });
  for (let i = 0; i < frames; i++) {
    if (stdinErr) break;
    const outT = (i + 0.5) / FPS;
    const active = [];
    phrases.forEach((p, idx) => { if (outT >= p.start && outT < p.end) active.push(idx); });
    const sig = active.join(',');
    if (sig !== lastSig) {
      lastSig = sig;
      if (!active.length) lastBuf = blank;
      else {
        drawOverlay(g, W, H, outT, phrases);
        const d = g.getImageData(0, 0, W, H).data;
        lastBuf = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
      }
    }
    if (!ff.stdin.write(lastBuf)) await Promise.race([new Promise((r) => ff.stdin.once('drain', r)), done]);
  }
  ff.stdin.end();
  try {
    await done;
    if (signal?.aborted) throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
    await fs.rename(tmp, outPath);
    return { file: outPath, frames, duration };
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
