import fs from 'node:fs/promises';
import path from 'node:path';
import { probe, extractAudio16k } from './media.js';
import { transcribe } from './transcribe.js';
import { makePlan, replan, editPlan } from './core/plan.js';
import { keepFromCuts } from './core/cuts.js';
import { renderVideo, applyMusicOnly } from './render.js';
import { brollFile } from './broll.js';
import { detectHook, detectChin, buildHook, prependHook, HOOK_SECONDS } from './hookRender.js';
import { PRESET } from './core/config.js';

const round = (x) => Math.round(x * 1000) / 1000;

/** Render del cuerpo (+ gancho delante si el proyecto lo tiene). Con gancho, el cuerpo se
 * renderiza aparte (body.mp4) y luego se pega: gancho 3 s + cuerpo = final.mp4. */
async function renderWithHook({ dir, input, info, hook, signal, onProgress, quality = 'preview', music = null, ...rest }) {
  if (!hook) return renderVideo({ dir, input, info, signal, onProgress, music, ...rest });
  onProgress?.(0);
  const preview = quality !== 'final';
  await buildHook({ dir, input: hook.hookFile ? path.join(dir, hook.hookFile) : input, info: hook.hookInfo || info, hook, signal, preview });
  const stats = await renderVideo({ dir, input, info, signal, ...rest, hookMode: { subtitleY: hook.subtitleY, preview }, outputFile: 'body.mp4', voiceFile: 'voice.wav', onProgress: (p) => onProgress?.(0.15 + 0.8 * p) });
  await prependHook({ dir, bodyFile: path.join(dir, 'body.mp4'), bodyVoice: path.join(dir, 'voice.wav'), audioK: preview ? '192k' : '320k' });
  await fs.rm(path.join(dir, 'body.mp4'), { force: true });
  // la música va después de pegar el gancho, para que suene continua de principio a fin
  if (music) await applyMusicOnly({ dir, outDur: stats.duration + HOOK_SECONDS, music, audioK: preview ? '192k' : '320k' });
  onProgress?.(1);
  return { ...stats, file: path.join(dir, 'final.mp4'), duration: stats.duration + HOOK_SECONDS, frames: stats.frames + HOOK_SECONDS * 30, hook: true, quality: preview ? 'preview' : 'final' };
}

/** Opciones del gancho. Con `hookFile` el gancho viene en su propio video (solo planos) y el cuerpo es el video completo. */
async function planHook({ dir, input, info, options }) {
  const h = options.hook;
  if (!h || !String(h.title || '').trim()) return { hook: null };
  const hookPath = h.hookFile ? path.join(dir, h.hookFile) : input;
  const hookInfo = h.hookFile ? await probe(hookPath) : info;
  if (hookInfo.duration > 60) throw new Error('El video del gancho dura más de 1 minuto');
  let starts = Array.isArray(h.starts) && h.starts.length === 3 ? h.starts.map(Number) : null;
  if (!starts) {
    const d = await detectHook({ input: hookPath, info: hookInfo, hookOnly: !!h.hookFile });
    if (!d.ok) return { hook: null, hookError: d.reason };
    starts = d.starts;
  }
  const bodyStart = h.hookFile ? 0 : (Number.isFinite(Number(h.bodyStart)) ? Number(h.bodyStart) : Math.max(...starts) + 1);
  let subtitleY = Number.isFinite(Number(h.subtitleY)) ? Number(h.subtitleY) : null;
  if (subtitleY === null) {
    // a la altura del cuello: debajo del mentón más bajo del video (con el zoom más fuerte), sin tapar la boca
    try {
      const f = await detectChin({ input, info, start: bodyStart });
      if (f.ok) {
        const z = PRESET.zoom.enabled ? PRESET.zoom.scaleMax : 1;
        subtitleY = Math.min(0.8, Math.max(0.4, 0.5 + (f.chin - 0.5) * z + 0.045));
      }
    } catch {}
  }
  return { hook: { title: String(h.title).trim(), starts, bodyStart, subtitleY: subtitleY ?? PRESET.hookSubtitle.centerYPct, hookFile: h.hookFile || null, hookInfo: h.hookFile ? hookInfo : null }, hookError: null };
}
export const headCut = (hook) => (hook && hook.bodyStart > 0 ? [{ s: 0, e: hook.bodyStart, head: true }] : []);

/** Edición automática completa: transcribir → plan → project.json → render. */
export async function processJob({ dir, input, options = {}, music, setStatus, signal }) {
  const info = await probe(input);
  if (info.duration > 125) throw new Error('El video dura más de 2 minutos');
  setStatus('analizando', 0.02);
  const wav = path.join(dir, 'audio16k.wav');
  const audio = await extractAudio16k(input, info, wav);
  const { hook, hookError } = await planHook({ dir, input, info, options });
  setStatus('transcribiendo', 0.05);
  const chunks = await transcribe(wav, dir, options.transcript);
  const wordCard = options.wordCard !== false;
  const manualCuts = headCut(hook);
  const plan = makePlan({ audio16k: audio, chunks, duration: info.duration, sensitivity: hook ? 'gancho' : (options.sensitivity || 'normal'), seed: options.seed || 1, wordCard, maxWords: hook ? 1 : null, manualCuts });
  const project = {
    version: 1, info, options, createdAt: new Date().toISOString(),
    words: plan.words, fillers: plan.fillers, phrases: plan.phrases, cuts: plan.cuts, zoomEvents: plan.zoomEvents, wordCardEvents: plan.wordCardEvents, seed: plan.seed, brollEvents: [],
    ...(hook ? { hook, manualCuts: plan.manualCuts } : {}), ...(hookError ? { hookError } : {}),
  };
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(project, (k, v) => (typeof v === 'number' ? round(v) : v), 1));
  setStatus('renderizando', 0.1);
  const stats = await renderWithHook({ dir, input, info, hook, plan, music, signal, onProgress: (p) => setStatus('renderizando', 0.1 + 0.9 * p) });
  return { ...stats, phrases: plan.phrases.length, cuts: plan.cuts.length, zooms: plan.zoomEvents.length, musicName: music?.name || null, ...(hookError ? { hookError } : {}) };
}

/** Re-render con un project.json revisado (textos, cortes, zooms editados). */
export async function rerenderJob({ dir, input, project, music, setStatus, signal, quality = 'preview' }) {
  const info = project.info || (await probe(input));
  setStatus('renderizando', 0.02);
  const wordCard = project.options?.wordCard !== false;
  // Las tarjetas de palabra se recalculan siempre desde cero aquí (nunca se reusan las
  // guardadas): son 100% automáticas y determinísticas por seed+cortes, así que no hay
  // ganancia en reusarlas, y reusarlas puede dejarlas desalineadas si los cortes cambiaron
  // en algún paso anterior sin volver a generarlas (bug: una palabra quedaba "pegada" en
  // pantalla varios segundos mientras el audio seguía avanzando).
  const plan = replan({ phrases: project.phrases, words: project.words, fillers: project.fillers, cuts: project.cuts, duration: info.duration, seed: project.seed || 1, zoomEvents: project.zoomEvents || null, wordCardEvents: null, wordCard });
  const merged = { ...project, phrases: plan.phrases, zoomEvents: plan.zoomEvents, wordCardEvents: plan.wordCardEvents };
  const brollEvents = [];
  for (const event of project.brollEvents || []) {
    const file = await brollFile(event.clipId);
    if (!file) throw new Error('No se encontró un clip B-roll aprobado');
    brollEvents.push({ ...event, file });
  }
  const hook = project.hook || null;
  const stats = await renderWithHook({ dir, input, info, hook, plan, music, brollEvents, signal, quality, onProgress: (p) => setStatus('renderizando', 0.02 + 0.98 * p) });
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(merged, (k, v) => (typeof v === 'number' ? round(v) : v), 1));
  return { ...stats, phrases: plan.phrases.length, cuts: plan.cuts.length, zooms: plan.zoomEvents.length, musicName: music?.name || null };
}

/** Aplica lo que Benjamin cambió en la revisión (palabras quitadas/recuperadas, texto, tiempo de palabras, cortes manuales en la línea de tiempo) y devuelve el project.json nuevo (sin renderizar). */
export async function editJob({ dir, project, removed, restored = new Set(), edits = {}, times = {}, manualCuts = [], protect = project.protect || [], brollEvents = [], fillersKeep = null, sensitivity = project.hook ? 'gancho' : (project.options?.sensitivity || 'normal') }) {
  const buf = await fs.readFile(path.join(dir, 'audio16k.wav'));
  const at = buf.indexOf('data');
  const pcm = buf.subarray(at + 8);
  const n = Math.floor(pcm.length / 4);
  const audio = new Float32Array(n);
  for (let i = 0; i < n; i++) audio[i] = pcm.readFloatLE(i * 4);
  const plan = editPlan({
    audio16k: audio, words: project.words, fillers: (project.fillers || []).map((f, i) => { const g = { ...f }; if (fillersKeep) { if (fillersKeep.includes(i)) g.k = true; else delete g.k; } return g; }), duration: project.info.duration,
    sensitivity, seed: project.seed || 1, removed: new Set(removed), restored: new Set(restored), edits, times, manualCuts, protect,
    wordCard: project.options?.wordCard !== false, maxWords: project.hook ? 1 : null,
  });
  return { ...project, options: { ...project.options, sensitivity }, words: plan.words, phrases: plan.phrases, cuts: plan.cuts, zoomEvents: plan.zoomEvents, wordCardEvents: plan.wordCardEvents, manualCuts: plan.manualCuts, protect: plan.protect || [], brollEvents };
}

/** Edición "cruda": solo cortes de silencio (perfil fuerte), sin subtítulos, sin tarjeta de
 * palabra, sin zoom y sin B-roll. Es el procesamiento por defecto para videos subidos directo
 * al sistema (no por Drive): a diferencia de renderRawVersion (que genera un raw.mp4 aparte
 * sobre un proyecto YA procesado), acá el resultado crudo ES el final.mp4 del job, así que
 * sigue el camino normal (se guarda, se avisa por ntfy y se empuja a Drive como cualquier
 * video listo). project.json guarda words/fillers/cuts reales (editables desde /review, igual
 * que un video normal), pero sin phrases/zoomEvents/wordCardEvents, para que el video no
 * tenga nada dibujado encima. */
export async function processJobRaw({ dir, input, options = {}, music, setStatus, signal }) {
  const info = await probe(input);
  if (info.duration > 125) throw new Error('El video dura más de 2 minutos');
  setStatus('analizando', 0.02);
  const wav = path.join(dir, 'audio16k.wav');
  const audio = await extractAudio16k(input, info, wav);
  setStatus('transcribiendo', 0.05);
  const chunks = await transcribe(wav, dir, options.transcript);
  const plan = makePlan({ audio16k: audio, chunks, duration: info.duration, sensitivity: options.sensitivity || 'fuerte', seed: options.seed || 1, wordCard: false });
  const project = {
    version: 1, info, options: { ...options, wordCard: false }, createdAt: new Date().toISOString(),
    words: plan.words, fillers: plan.fillers, phrases: [], cuts: plan.cuts, zoomEvents: [], wordCardEvents: [], seed: plan.seed, brollEvents: [],
  };
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(project, (k, v) => (typeof v === 'number' ? round(v) : v), 1));
  setStatus('renderizando', 0.1);
  const rawPlan = { ...plan, phrases: [], zoomEvents: [], wordCardEvents: [] };
  const stats = await renderVideo({ dir, input, info, plan: rawPlan, music, signal, onProgress: (p) => setStatus('renderizando', 0.1 + 0.9 * p) });
  return { ...stats, phrases: 0, cuts: plan.cuts.length, zooms: 0, musicName: music?.name || null };
}

/** Genera una versión aparte totalmente cruda de un video de Talking Head: solo los cortes
 * (con el perfil más fuerte), sin subtítulos, sin tarjeta de palabra, sin zoom y sin B-roll.
 * No toca project.json ni final.mp4 de la versión editada normal; queda guardada aparte
 * como raw.mp4, así que ambas versiones conviven. */
export async function renderRawVersion({ dir, input, project, music, setStatus, signal }) {
  const info = project.info || (await probe(input));
  setStatus('renderizando', 0.02);
  const removed = new Set(), restored = new Set();
  (project.words || []).forEach((w, i) => {
    if (w.x) removed.add(i);
    if (w.k && !w.x) restored.add(i);
  });
  const next = await editJob({
    dir, project, removed, restored, edits: {}, times: {},
    manualCuts: project.manualCuts || [], brollEvents: [], sensitivity: 'fuerte',
  });
  // editJob no devuelve `keep` (se recalcula siempre desde `cuts`, igual que en rerenderJob).
  const { keep, outDuration } = keepFromCuts(next.cuts, info.duration);
  const plan = {
    phrases: [], words: next.words, fillers: next.fillers, cuts: next.cuts, keep, outDuration,
    zoomEvents: [], wordCardEvents: [],
  };
  const stats = await renderVideo({
    dir, input, info, plan, music, brollEvents: [], signal,
    outputFile: 'raw.mp4', voiceFile: 'voice_raw.wav',
    onProgress: (p) => setStatus('renderizando', 0.02 + 0.98 * p),
  });
  return { ...stats, cuts: next.cuts.length };
}

/** Recalcula cortes de un proyecto existente sin perder palabras quitadas/recuperadas ni ajustes manuales. */
export async function strengthenJobCuts({ dir, project, sensitivity = 'fuerte' }) {
  if (project.hook) sensitivity = 'gancho';
  const removed = new Set(), restored = new Set();
  (project.words || []).forEach((w, i) => {
    if (w.x) removed.add(i);
    if (w.k && !w.x) restored.add(i);
  });
  return editJob({ dir, project, removed, restored, edits: {}, times: {}, manualCuts: project.manualCuts || [], brollEvents: project.brollEvents || [], sensitivity });
}

/** Cambia el gancho de un video ya procesado (título, segundo de cada plano, desde dónde empieza el cuerpo) y devuelve el project.json nuevo (sin renderizar). */
export async function updateHookProject({ dir, project, patch }) {
  const prev = project.hook || { title: '', starts: [0, 1, 2], bodyStart: 0, titleY: 0.36 };
  const title = String(patch.title ?? prev.title).trim();
  if (!title) throw new Error('Escribe el título del gancho');
  const starts = (patch.starts ?? prev.starts).map(Number);
  const hookDur = prev.hookInfo?.duration ?? project.info.duration;
  if (starts.length !== 3 || starts.some((x) => !Number.isFinite(x) || x < 0 || x + 1 > hookDur + 0.05)) throw new Error('Los 3 planos deben quedar dentro del video');
  const bodyStart = prev.hookFile ? 0 : (Number.isFinite(Number(patch.bodyStart)) ? Number(patch.bodyStart) : prev.bodyStart);
  if (!(bodyStart >= 0 && bodyStart < project.info.duration - 1)) throw new Error('El cuerpo debe empezar antes del final del video');
  const hook = { ...prev, title, starts, bodyStart, subtitleY: prev.subtitleY ?? PRESET.hookSubtitle.centerYPct };
  const removed = new Set(), restored = new Set();
  (project.words || []).forEach((w, i) => {
    if (w.x) removed.add(i);
    if (w.k && !w.x) restored.add(i);
  });
  const others = (project.manualCuts || []).filter((c) => !(c.head || (!prev.hookFile && c.s <= 0.001)));
  return editJob({
    dir, project: { ...project, hook }, removed, restored, edits: {}, times: {},
    manualCuts: [...headCut(hook), ...others], brollEvents: project.brollEvents || [], sensitivity: 'gancho',
  }).then((next) => ({ ...next, hook }));
}
