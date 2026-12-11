import fs from 'node:fs/promises';
import path from 'node:path';
import { probe, extractAudio16k } from './media.js';
import { transcribe } from './transcribe.js';
import { makePlan, replan, editPlan } from './core/plan.js';
import { keepFromCuts } from './core/cuts.js';
import { renderVideo } from './render.js';
import { brollFile } from './broll.js';

const round = (x) => Math.round(x * 1000) / 1000;

/** Edición automática completa: transcribir → plan → project.json → render. */
export async function processJob({ dir, input, options = {}, music, setStatus, signal }) {
  const info = await probe(input);
  if (info.duration > 125) throw new Error('El video dura más de 2 minutos');
  setStatus('analizando', 0.02);
  const wav = path.join(dir, 'audio16k.wav');
  const audio = await extractAudio16k(input, info, wav);
  setStatus('transcribiendo', 0.05);
  const chunks = await transcribe(wav, dir, options.transcript);
  const wordCard = options.wordCard !== false;
  const plan = makePlan({ audio16k: audio, chunks, duration: info.duration, sensitivity: options.sensitivity || 'normal', seed: options.seed || 1, wordCard });
  const project = {
    version: 1, info, options, createdAt: new Date().toISOString(),
    words: plan.words, fillers: plan.fillers, phrases: plan.phrases, cuts: plan.cuts, zoomEvents: plan.zoomEvents, wordCardEvents: plan.wordCardEvents, seed: plan.seed, brollEvents: [],
  };
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(project, (k, v) => (typeof v === 'number' ? round(v) : v), 1));
  setStatus('renderizando', 0.1);
  const stats = await renderVideo({ dir, input, info, plan, music, signal, onProgress: (p) => setStatus('renderizando', 0.1 + 0.9 * p) });
  return { ...stats, phrases: plan.phrases.length, cuts: plan.cuts.length, zooms: plan.zoomEvents.length, musicName: music?.name || null };
}

/** Re-render con un project.json revisado (textos, cortes, zooms editados). */
export async function rerenderJob({ dir, input, project, music, setStatus, signal }) {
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
  const stats = await renderVideo({ dir, input, info, plan, music, brollEvents, signal, onProgress: (p) => setStatus('renderizando', 0.02 + 0.98 * p) });
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(merged, (k, v) => (typeof v === 'number' ? round(v) : v), 1));
  return { ...stats, phrases: plan.phrases.length, cuts: plan.cuts.length, zooms: plan.zoomEvents.length, musicName: music?.name || null };
}

/** Aplica lo que Benjamin cambió en la revisión (palabras quitadas/recuperadas, texto, tiempo de palabras, cortes manuales en la línea de tiempo) y devuelve el project.json nuevo (sin renderizar). */
export async function editJob({ dir, project, removed, restored = new Set(), edits = {}, times = {}, manualCuts = [], brollEvents = [], sensitivity = project.options?.sensitivity || 'normal' }) {
  const buf = await fs.readFile(path.join(dir, 'audio16k.wav'));
  const at = buf.indexOf('data');
  const pcm = buf.subarray(at + 8);
  const n = Math.floor(pcm.length / 4);
  const audio = new Float32Array(n);
  for (let i = 0; i < n; i++) audio[i] = pcm.readFloatLE(i * 4);
  const plan = editPlan({
    audio16k: audio, words: project.words, fillers: project.fillers || [], duration: project.info.duration,
    sensitivity, seed: project.seed || 1, removed: new Set(removed), restored: new Set(restored), edits, times, manualCuts,
    wordCard: project.options?.wordCard !== false,
  });
  return { ...project, options: { ...project.options, sensitivity }, words: plan.words, phrases: plan.phrases, cuts: plan.cuts, zoomEvents: plan.zoomEvents, wordCardEvents: plan.wordCardEvents, manualCuts: plan.manualCuts, brollEvents };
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
  const removed = new Set(), restored = new Set();
  (project.words || []).forEach((w, i) => {
    if (w.x) removed.add(i);
    if (w.k && !w.x) restored.add(i);
  });
  return editJob({ dir, project, removed, restored, edits: {}, times: {}, manualCuts: project.manualCuts || [], brollEvents: project.brollEvents || [], sensitivity });
}
