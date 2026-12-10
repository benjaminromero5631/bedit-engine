// Formato "Conversación": completamente aislado de Talking Head (jobs.js/pipeline.js/
// render.js/review.js) y de Collage (collage.js/collageRender.js/collageReview.js). No
// comparte almacenamiento ni cola con esos — su propia carpeta, su propio estado.
//
// Flujo: se sube un video largo (dos personas conversando, audio mezclado en una sola
// pista) → se transcribe y se cortan silencios dejando más aire que Talking Head, sin
// quitar muletillas y sin detectar "tomas repetidas" (podría cortar a la otra persona) →
// queda un video limpio continuo (clean.mp4, sin subtítulos ni zoom) para marcar clips
// encima → cada clip marcado se renderiza aparte con subtítulo coloreado por persona
// (asignación inicial automática por turnos de pausa, corregible a mano) y un zoom con
// tope para que las dos personas queden siempre en cuadro.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { probe, extractAudio16k } from './media.js';
import { transcribe } from './transcribe.js';
import { makePlan } from './core/plan.js';
import { srcToOut } from './core/cuts.js';
import { renderVideo, quantizeKeep } from './render.js';
import { renderConversationClip } from './conversacionRender.js';
import { notifyPhone } from './jobs.js';

const ROOT = path.join(process.env.DATA_DIR || '/data', 'conversacion');
const SOURCES = path.join(ROOT, 'sources');
const safeId = (id) => /^[a-f0-9]{16}$/.test(id);
const sourceDir = (id) => path.join(SOURCES, id);
const round = (x) => Math.round(x * 1000) / 1000;

export const DEFAULT_SPEAKER_COLORS = { a: '#ffffff', b: '#ffe066' };
const TURN_GAP_SEC = 0.9;     // pausa mínima para asumir que cambió quién habla
const MAX_CLIP_SEC = 80;      // 1:20

async function readJson(file, fallback) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; } }
async function readSourceRaw(id) { return safeId(id) ? readJson(path.join(sourceDir(id), 'source.json'), null) : null; }
async function saveSource(s) {
  const file = path.join(sourceDir(s.id), 'source.json');
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  await fs.writeFile(tmp, JSON.stringify(s, (k, v) => (typeof v === 'number' ? round(v) : v), 1));
  await fs.rename(tmp, file);
}
async function readProject(id) { return readJson(path.join(sourceDir(id), 'project.json'), null); }
async function saveProject(id, p) {
  await fs.writeFile(path.join(sourceDir(id), 'project.json'), JSON.stringify(p, (k, v) => (typeof v === 'number' ? round(v) : v), 1));
}

function publicClip(c) {
  return {
    id: c.id, s: c.s, e: c.e, status: c.status, error: c.error || null, approved: !!c.approved, published: !!c.published,
    createdAt: c.createdAt, duration: round(c.e - c.s), warning: (c.e - c.s) > MAX_CLIP_SEC,
  };
}
function publicSource(s) {
  return {
    id: s.id, status: s.status, progress: s.progress, error: s.error || null, title: s.title, createdAt: s.createdAt,
    duration: s.duration || 0, speakerColors: s.speakerColors || DEFAULT_SPEAKER_COLORS,
    clips: (s.clips || []).map(publicClip),
  };
}

/** srcToOut puede devolver -1 si el instante cae justo dentro de un tramo cortado (p.ej. el
 * borde de una frase mordido por el padding del corte). Para no perder la frase, se prueba
 * con pequeños empujones hacia adelante/atrás hasta encontrar un punto que sí quedó en el
 * video final. */
function srcToOutClamped(keep, t) {
  let v = srcToOut(keep, t);
  if (v >= 0) return v;
  for (let d = 0.02; d <= 0.4; d += 0.02) {
    v = srcToOut(keep, t + d); if (v >= 0) return v;
    v = srcToOut(keep, t - d); if (v >= 0) return v;
  }
  return keep.length ? keep[keep.length - 1].o + (keep[keep.length - 1].e - keep[keep.length - 1].s) : 0;
}

/** Asigna un hablante inicial a cada frase alternando cada vez que hay una pausa larga
 * (cambio de turno). Es solo un punto de partida: se corrige a mano en el editor. */
function assignSpeakersByTurn(phrases) {
  let speaker = 'a', prevEnd = null;
  return phrases.map((p) => {
    if (prevEnd !== null && p.start - prevEnd > TURN_GAP_SEC) speaker = speaker === 'a' ? 'b' : 'a';
    prevEnd = p.end;
    return { start: p.start, end: p.end, text: p.text, speaker };
  });
}

export async function initConversacion() {
  await fs.mkdir(SOURCES, { recursive: true });
  for (const id of await fs.readdir(SOURCES).catch(() => [])) {
    const s = await readSourceRaw(id);
    if (!s) continue;
    if (['analizando', 'transcribiendo', 'renderizando'].includes(s.status)) processSource(id).catch(() => {});
    for (const c of s.clips || []) {
      if (['en_cola', 'renderizando'].includes(c.status)) enqueueClipRender(id, c.id);
    }
  }
}

export async function listConversacionSources() {
  const out = [];
  for (const id of await fs.readdir(SOURCES).catch(() => [])) {
    const s = await readSourceRaw(id);
    if (s) out.push(publicSource(s));
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export async function getConversacionSource(id) {
  const s = await readSourceRaw(id);
  if (!s) return null;
  const out = publicSource(s);
  if (s.status === 'listo') {
    const project = await readProject(id);
    if (project) out.phrases = project.phrases.map((p, i) => ({ i, start: p.start, end: p.end, text: p.text, speaker: p.speaker ?? null }));
  }
  return out;
}

export async function conversacionCleanFile(id) {
  const s = await readSourceRaw(id);
  if (!s || s.status !== 'listo') return null;
  return path.join(sourceDir(id), 'clean.mp4');
}

export async function conversacionClipFile(id, clipId) {
  const s = await readSourceRaw(id);
  const clip = (s?.clips || []).find((c) => c.id === clipId);
  if (!clip || clip.status !== 'listo') return null;
  return path.join(sourceDir(id), 'clips', clipId, 'final.mp4');
}

export async function createConversacionSource({ filename, ext, title }) {
  const id = crypto.randomBytes(8).toString('hex');
  const dir = sourceDir(id);
  await fs.mkdir(dir, { recursive: true });
  const input = path.join(dir, `input.${ext}`);
  await fs.rename(filename, input);
  const source = {
    id, status: 'analizando', progress: 0, error: null, title: title || null, createdAt: new Date().toISOString(),
    duration: 0, speakerColors: { ...DEFAULT_SPEAKER_COLORS }, clips: [],
  };
  await saveSource(source);
  processSource(id).catch(() => {});
  return publicSource(source);
}

async function patchSource(id, patch) {
  const s = await readSourceRaw(id);
  if (!s) return;
  Object.assign(s, patch);
  await saveSource(s);
}

// Exportada también para pruebas de punta a punta (permite preparar `transcript.json` antes
// de disparar el procesamiento, sin pelear con la carrera del fire-and-forget de más abajo).
export async function processSource(id) {
  const dir = sourceDir(id);
  try {
    const files = await fs.readdir(dir);
    const inputName = files.find((f) => f.startsWith('input.'));
    if (!inputName) throw new Error('Falta el archivo de entrada');
    const input = path.join(dir, inputName);
    const info = await probe(input);
    if (info.duration > 40 * 60) throw new Error('El video dura más de 40 minutos');
    await patchSource(id, { status: 'analizando', progress: 0.02 });
    const wav = path.join(dir, 'audio16k.wav');
    const audio = await extractAudio16k(input, info, wav);
    await patchSource(id, { status: 'transcribiendo', progress: 0.05 });
    const chunks = await transcribe(wav, dir, null);
    // sensitivity 'conversacion' (más aire entre frases), sin muletillas ni repeticiones:
    // ver cuts.js/plan.js para el porqué.
    const plan = makePlan({
      audio16k: audio, chunks, duration: info.duration, sensitivity: 'conversacion', seed: 1,
      wordCard: false, stripFillers: false, skipRepeats: true,
    });
    const speaking = assignSpeakersByTurn(plan.phrases);
    // Las frases de makePlan están en el tiempo del video ORIGINAL (antes de cortar). Pero
    // los clips se marcan mirando clean.mp4 (ya cortado), así que acá se convierten una sola
    // vez al tiempo de clean.mp4 para que todo lo que se guarda quede en el mismo eje.
    const q = quantizeKeep(plan.keep, info.duration);
    const phrases = speaking
      .map((p) => ({ ...p, start: srcToOutClamped(q.keep, p.start), end: srcToOutClamped(q.keep, p.end) }))
      .filter((p) => p.end > p.start);
    await saveProject(id, {
      version: 1, info, phrases, words: plan.words, fillers: plan.fillers, cuts: plan.cuts, seed: plan.seed,
      createdAt: new Date().toISOString(),
    });
    await patchSource(id, { status: 'renderizando', progress: 0.1 });
    // El video limpio no lleva subtítulos/zoom/tarjeta/B-roll: solo los cortes, para que
    // Benjamin marque los clips sobre un video continuo y liviano de mirar.
    const emptyPlan = { ...plan, phrases: [], zoomEvents: [], wordCardEvents: [] };
    const stats = await renderVideo({
      dir, input, info, plan: emptyPlan, music: null, brollEvents: [],
      outputFile: 'clean.mp4', voiceFile: 'voice_clean.wav',
      onProgress: (p) => patchSource(id, { status: 'renderizando', progress: 0.1 + 0.9 * p }),
    });
    await patchSource(id, { status: 'listo', progress: 1, error: null, duration: stats.duration });
    await notifyPhone({
      title: 'Conversación: video limpio listo', tags: 'scissors',
      body: `${(await readSourceRaw(id))?.title || id}: ya puedes marcar los clips`,
      click: (process.env.PUBLIC_URL || 'https://godkeys-bedit-engine.djq22s.easypanel.host') + '/conversacion',
    });
  } catch (e) {
    console.error('Conversación', id, 'falló:', e.message);
    await patchSource(id, { status: 'error', error: String(e.message).slice(0, 1500) });
  }
}

export async function addConversacionClip(id, { s, e }) {
  const src = await readSourceRaw(id);
  if (!src) throw new Error('No existe esa fuente');
  if (src.status !== 'listo') throw new Error('Todavía no está lista para marcar clips');
  if (!(Number.isFinite(s) && Number.isFinite(e) && e > s)) throw new Error('Rango inválido');
  const clip = {
    id: crypto.randomBytes(8).toString('hex'), s: Math.max(0, round(s)), e: Math.min(src.duration, round(e)),
    status: 'pendiente', error: null, approved: false, published: false, createdAt: new Date().toISOString(),
  };
  if (clip.e - clip.s < 0.3) throw new Error('El clip es demasiado corto');
  src.clips = [...(src.clips || []), clip];
  await saveSource(src);
  return publicClip(clip);
}

export async function updateConversacionClip(id, clipId, { s, e }) {
  const src = await readSourceRaw(id);
  if (!src) throw new Error('No existe esa fuente');
  const clip = (src.clips || []).find((c) => c.id === clipId);
  if (!clip) throw new Error('No existe ese clip');
  if (Number.isFinite(s)) clip.s = Math.max(0, round(s));
  if (Number.isFinite(e)) clip.e = Math.min(src.duration, round(e));
  if (clip.e - clip.s < 0.3) throw new Error('Rango inválido');
  clip.status = 'pendiente'; clip.approved = false; clip.published = false;
  await saveSource(src);
  return publicClip(clip);
}

export async function removeConversacionClip(id, clipId) {
  const src = await readSourceRaw(id);
  if (!src) throw new Error('No existe esa fuente');
  src.clips = (src.clips || []).filter((c) => c.id !== clipId);
  await saveSource(src);
  await fs.rm(path.join(sourceDir(id), 'clips', clipId), { recursive: true, force: true });
  return { ok: true };
}

export async function swapConversacionSpeakerColors(id) {
  const src = await readSourceRaw(id);
  if (!src) throw new Error('No existe esa fuente');
  const { a, b } = src.speakerColors || DEFAULT_SPEAKER_COLORS;
  src.speakerColors = { a: b, b: a };
  await saveSource(src);
  return src.speakerColors;
}

export async function setConversacionPhraseSpeaker(id, phraseIndex, speaker) {
  if (!['a', 'b', null].includes(speaker)) throw new Error('Hablante inválido');
  const project = await readProject(id);
  if (!project || !project.phrases[phraseIndex]) throw new Error('No existe esa frase');
  project.phrases[phraseIndex].speaker = speaker;
  await saveProject(id, project);
  return { ok: true };
}

// ── render de clips: cola simple en memoria, igual de espíritu que la de collage.js ──
const clipQueue = [];
let clipRendering = false;
function enqueueClipRender(sourceId, clipId) {
  clipQueue.push({ sourceId, clipId });
  pumpClips();
}
async function pumpClips() {
  if (clipRendering) return;
  clipRendering = true;
  while (clipQueue.length) {
    const { sourceId, clipId } = clipQueue.shift();
    await renderOneClip(sourceId, clipId).catch((e) => console.error('Conversación clip', clipId, 'falló:', e.message));
  }
  clipRendering = false;
}

async function setClipStatus(sourceId, clipId, patch) {
  const src = await readSourceRaw(sourceId);
  if (!src) return;
  const clip = (src.clips || []).find((c) => c.id === clipId);
  if (!clip) return;
  Object.assign(clip, patch);
  await saveSource(src);
}

async function renderOneClip(sourceId, clipId) {
  const src = await readSourceRaw(sourceId);
  if (!src) return;
  const clip = (src.clips || []).find((c) => c.id === clipId);
  if (!clip) return;
  await setClipStatus(sourceId, clipId, { status: 'renderizando', progress: 0.02, error: null });
  try {
    const project = await readProject(sourceId);
    if (!project) throw new Error('Falta el proyecto de esta fuente');
    const dir = sourceDir(sourceId);
    const clipDir = path.join(dir, 'clips', clipId);
    await fs.mkdir(clipDir, { recursive: true });
    const colors = src.speakerColors || DEFAULT_SPEAKER_COLORS;
    const phrases = project.phrases
      .filter((p) => p.end > clip.s && p.start < clip.e)
      .map((p) => ({
        start: Math.max(0, p.start - clip.s), end: Math.min(clip.e - clip.s, p.end - clip.s), text: p.text, kind: 'base',
        fill: p.speaker === null ? null : (colors[p.speaker] || colors.a),
      }));
    await renderConversationClip({
      cleanPath: path.join(dir, 'clean.mp4'), outPath: path.join(clipDir, 'final.mp4'),
      start: clip.s, end: clip.e, phrases, seed: 1,
      onProgress: (p) => setClipStatus(sourceId, clipId, { status: 'renderizando', progress: Math.round((0.02 + 0.98 * p) * 1000) / 1000 }),
    });
    await setClipStatus(sourceId, clipId, { status: 'listo', progress: 1, error: null });
  } catch (e) {
    await setClipStatus(sourceId, clipId, { status: 'error', error: String(e.message).slice(0, 1500) });
  }
}

/** Botón "Editar clips": procesa (o reprocesa) todos los clips marcados de esta fuente. */
export async function startConversacionClipsRender(id) {
  const src = await readSourceRaw(id);
  if (!src) throw new Error('No existe esa fuente');
  if (src.status !== 'listo') throw new Error('El video limpio todavía no está listo');
  if (!(src.clips || []).length) throw new Error('No has marcado ningún clip todavía');
  for (const c of src.clips) { c.status = 'en_cola'; c.error = null; }
  await saveSource(src);
  for (const c of src.clips) enqueueClipRender(id, c.id);
  return { queued: src.clips.length };
}

export async function setConversacionClipState(sourceId, clipId, state) {
  if (!['pendiente', 'aprobado', 'publicado'].includes(state)) throw new Error('Estado no válido');
  const src = await readSourceRaw(sourceId);
  if (!src) throw new Error('No existe esa fuente');
  const clip = (src.clips || []).find((c) => c.id === clipId);
  if (!clip) throw new Error('No existe ese clip');
  if (['aprobado', 'publicado'].includes(state) && clip.status !== 'listo') throw new Error('Aún no está listo');
  clip.approved = ['aprobado', 'publicado'].includes(state);
  clip.published = state === 'publicado';
  await saveSource(src);
  return publicClip(clip);
}

export async function removeConversacionSource(id) {
  await fs.rm(sourceDir(id), { recursive: true, force: true });
  return { ok: true };
}

/** Para el recordatorio ntfy periódico (igual que Talking Head y Frase+B-roll). */
export async function countConversacionPendingApprovals() {
  let count = 0;
  for (const id of await fs.readdir(SOURCES).catch(() => [])) {
    const s = await readSourceRaw(id);
    if (!s) continue;
    for (const c of s.clips || []) if (c.approved && !c.published) count++;
  }
  return count;
}
