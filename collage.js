// Formato "Talking head + collage de imágenes": aislado de Talking Head y de los
// demás formatos (no comparte almacenamiento ni código con pipeline.js/render.js
// de Talking Head, ni con phraseBroll.js). Usa su propia biblioteca de imágenes
// (collageImages.js) y su propio render (collageRender.js).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { probe, extractAudio16k, run } from './media.js';
import { transcribe } from './transcribe.js';
import { makePlan, replan } from './core/plan.js';
import { renderCollageVideo, musicAudioFilter } from './collageRender.js';
import { listCollageImages, collageImageFile } from './collageImages.js';
import { chooseCollageMode, chooseCollageImages, buildDynamicSchedule, chooseSubtitleStyles } from './collageSelect.js';
import { detectFacePosition } from './collageFace.js';
import { musicByName, createJob, updateJob, enqueue, pickWordCardDefault } from './jobs.js';

const ROOT = path.join(process.env.DATA_DIR || '/data', 'collage');
const DRAFTS = path.join(ROOT, 'drafts');
const active = new Map();
const renderQueue = [];
let rendering = false;
const safeId = (id) => /^[a-f0-9]{16}$/.test(id);
const draftDir = (id) => path.join(DRAFTS, id);
const round = (x) => Math.round(x * 1000) / 1000;

async function readJson(file, fallback) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; } }
async function readDraftRaw(id) { return safeId(id) ? readJson(path.join(draftDir(id), 'draft.json'), null) : null; }
async function saveDraft(draft) {
  const file = path.join(draftDir(draft.id), 'draft.json');
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  await fs.writeFile(tmp, JSON.stringify(draft, (k, v) => (typeof v === 'number' ? round(v) : v), 1));
  await fs.rename(tmp, file);
}
const DEFAULT_IMAGE_SCALE = 1;
const clampImageScale = (x) => Math.min(1.6, Math.max(0.6, Number(x) || DEFAULT_IMAGE_SCALE));
const DEFAULT_IMAGE_OFFSET_Y = 0;
const clampImageOffsetY = (x) => Math.min(0.15, Math.max(-0.15, Number(x) || DEFAULT_IMAGE_OFFSET_Y));

function publicDraft(d) {
  return { id: d.id, status: d.status, progress: d.progress, error: d.error, title: d.title, count: d.count, mode: d.mode, position: d.position,
    imageScale: d.imageScale ?? DEFAULT_IMAGE_SCALE, imageOffsetY: d.imageOffsetY ?? DEFAULT_IMAGE_OFFSET_Y,
    duration: d.duration, warning: d.warning, approved: !!d.approved, published: !!d.published, createdAt: d.createdAt, renderVersion: d.renderVersion || 0, musicName: d.musicName || null };
}

export async function initCollage() {
  await fs.mkdir(DRAFTS, { recursive: true });
  const pending = [];
  for (const id of await fs.readdir(DRAFTS).catch(() => [])) {
    const draft = await readDraftRaw(id);
    if (draft && ['renderizando', 'en_cola'].includes(draft.status)) pending.push(draft);
  }
  pending.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  for (const draft of pending) startRender(draft);
}

export async function listCollageDrafts() {
  const out = [];
  for (const id of await fs.readdir(DRAFTS).catch(() => [])) {
    const d = await readDraftRaw(id);
    if (d) out.push(publicDraft(d));
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
export async function getCollageDraft(id) {
  const d = await readDraftRaw(id);
  if (!d) return null;
  return { ...publicDraft(d), subtitleStyles: d.subtitleStyles, images: d.images };
}
export async function collageDraftFile(id) {
  const d = await readDraftRaw(id);
  if (!d || d.status !== 'listo') return null;
  return path.join(draftDir(id), 'final.mp4');
}

async function buildPlanFor(dir, input, info) {
  const wav = path.join(dir, 'audio16k.wav');
  const audio = await extractAudio16k(input, info, wav);
  const chunks = await transcribe(wav, dir, null);
  // 'fuerte' = mismos cortes agresivos que Talking Head usa cuando se aplica
  // "Aplicar cortes más fuertes": deja menos espacios vacíos/pausas entre frases.
  const plan = makePlan({ audio16k: audio, chunks, duration: info.duration, sensitivity: 'fuerte', seed: 1 });
  return plan;
}

export async function createCollageDraft({ filename, ext, title }) {
  const id = crypto.randomBytes(8).toString('hex');
  const dir = draftDir(id);
  await fs.mkdir(dir, { recursive: true });
  const input = path.join(dir, `input.${ext}`);
  await fs.rename(filename, input);
  let info;
  try {
    info = await probe(input);
    if (info.duration > 125) throw new Error('El video dura más de 2 minutos');
    const plan = await buildPlanFor(dir, input, info);
    const library = await listCollageImages();
    const { count, mode, position: randomPosition } = chooseCollageMode();
    const position = (await detectFacePosition({ input, info })) || randomPosition;
    const { imageIds, warning } = chooseCollageImages({ library, words: plan.words, count, mode });
    const subtitleStyles = chooseSubtitleStyles(plan.phrases.length);
    const schedule = mode === 'dinamico' ? buildDynamicSchedule(info.duration) : null;
    const draft = {
      id, status: 'en_cola', progress: 0, error: null, title: String(title || '').slice(0, 120) || null,
      count, mode, position, imageScale: DEFAULT_IMAGE_SCALE, imageOffsetY: DEFAULT_IMAGE_OFFSET_Y, images: imageIds, subtitleStyles, schedule, warning,
      words: plan.words, phrases: plan.phrases, cuts: plan.cuts, zoomEvents: plan.zoomEvents, seed: plan.seed,
      duration: null, approved: false, published: false, createdAt: new Date().toISOString(),
    };
    await saveDraft(draft);
    startRender(draft);
    return publicDraft(draft);
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

function startRender(draft) {
  if (active.has(draft.id)) return;
  const queued = rendering || renderQueue.length > 0;
  draft.status = queued ? 'en_cola' : 'renderizando';
  draft.progress = queued ? 0 : 0.03;
  active.set(draft.id, true);
  renderQueue.push(draft);
  void saveDraft(draft).then(() => pumpCollageRenders()).catch((error) => {
    active.delete(draft.id);
    const index = renderQueue.findIndex((item) => item.id === draft.id);
    if (index >= 0) renderQueue.splice(index, 1);
    console.error('No se pudo guardar el trabajo de collage en cola', error);
  });
}

async function renderDraftFile(draft) {
  const dir = draftDir(draft.id);
  const ext = (await fs.readdir(dir)).find((f) => f.startsWith('input.'))?.split('.').pop() || 'mp4';
  const input = path.join(dir, `input.${ext}`);
  const info = await probe(input);
  const plan = { words: draft.words, phrases: draft.phrases, zoomEvents: draft.zoomEvents, keep: replan({ phrases: draft.phrases, words: draft.words, fillers: [], cuts: draft.cuts, duration: info.duration, seed: draft.seed || 1, zoomEvents: draft.zoomEvents }).keep };
  const images = [];
  for (const imgId of draft.images) {
    const file = await collageImageFile(imgId);
    if (!file) throw new Error('Una de las imágenes elegidas ya no está en la biblioteca. Vuelve a mezclar.');
    images.push({ id: imgId, file });
  }
  const collagePlan = { count: draft.count, mode: draft.mode, position: draft.position, title: draft.title, images, subtitleStyles: draft.subtitleStyles, schedule: draft.schedule || [0], imageScale: draft.imageScale ?? DEFAULT_IMAGE_SCALE, imageOffsetY: draft.imageOffsetY ?? DEFAULT_IMAGE_OFFSET_Y };
  const onProgress = (p) => { draft.progress = p; void saveDraft(draft).catch(() => {}); };
  const stats = await renderCollageVideo({ dir, input, info, plan, collagePlan, onProgress });
  return stats;
}

async function pumpCollageRenders() {
  if (rendering) return;
  rendering = true;
  while (renderQueue.length) {
    const draft = renderQueue.shift();
    try {
      draft.status = 'renderizando'; draft.progress = 0.03; await saveDraft(draft);
      const stats = await renderDraftFile(draft);
      const latest = await readDraftRaw(draft.id);
      if (latest) {
        latest.status = 'listo'; latest.progress = 1; latest.error = null; latest.duration = stats.duration; latest.renderVersion = (latest.renderVersion || 0) + 1;
        // El render siempre deja la voz limpia (sin música); si el borrador ya tenía una
        // canción elegida, se reaplica aquí para que "Mezclar de nuevo"/"Aplicar cambios"/
        // "Cortes más fuertes" no la hagan desaparecer.
        if (latest.musicName) {
          try {
            const track = await musicByName(latest.musicName);
            if (track) await mixCollageMusic(draftDir(latest.id), latest.duration, track);
            else latest.musicName = null;
          } catch { latest.musicName = null; }
        }
        await saveDraft(latest);
      }
    } catch (error) {
      const latest = await readDraftRaw(draft.id);
      if (latest) { latest.status = 'error'; latest.progress = 0; latest.error = String(error.message || error).slice(0, 1200); await saveDraft(latest); }
    } finally { active.delete(draft.id); }
  }
  rendering = false;
}

export async function regenerateCollageDraft(id) {
  const draft = await readDraftRaw(id);
  if (!draft) throw new Error('No existe ese borrador');
  if (['renderizando', 'en_cola'].includes(draft.status)) throw new Error('Este video se está procesando; espera a que termine.');
  const library = await listCollageImages();
  const { count, mode, position: randomPosition } = chooseCollageMode();
  let position = randomPosition;
  try {
    const dir = draftDir(draft.id);
    const ext = (await fs.readdir(dir)).find((f) => f.startsWith('input.'))?.split('.').pop() || 'mp4';
    const input = path.join(dir, `input.${ext}`);
    const info = await probe(input);
    position = (await detectFacePosition({ input, info })) || randomPosition;
  } catch { /* si falla, se queda con la elección al azar */ }
  const { imageIds, warning } = chooseCollageImages({ library, words: draft.words, count, mode });
  draft.count = count; draft.mode = mode; draft.position = position; draft.images = imageIds; draft.warning = warning;
  draft.schedule = mode === 'dinamico' ? buildDynamicSchedule(draft.phrases.length ? draft.phrases[draft.phrases.length - 1].end : 20) : null;
  draft.subtitleStyles = chooseSubtitleStyles(draft.phrases.length);
  startRender(draft);
  return publicDraft(draft);
}

// Recalcula transcripción + cortes desde cero con el perfil de corte actual (ahora 'fuerte').
// Pensado para borradores viejos creados antes del cambio a cortes más fuertes.
export async function recutCollageDraft(id) {
  const draft = await readDraftRaw(id);
  if (!draft) throw new Error('No existe ese borrador');
  if (['renderizando', 'en_cola'].includes(draft.status)) throw new Error('Este video se está procesando; espera a que termine.');
  const dir = draftDir(draft.id);
  const ext = (await fs.readdir(dir)).find((f) => f.startsWith('input.'))?.split('.').pop() || 'mp4';
  const input = path.join(dir, `input.${ext}`);
  const info = await probe(input);
  const plan = await buildPlanFor(dir, input, info);
  draft.words = plan.words; draft.phrases = plan.phrases; draft.cuts = plan.cuts; draft.zoomEvents = plan.zoomEvents; draft.seed = plan.seed;
  draft.subtitleStyles = chooseSubtitleStyles(draft.phrases.length);
  if (draft.mode === 'dinamico') draft.schedule = buildDynamicSchedule(draft.phrases.length ? draft.phrases[draft.phrases.length - 1].end : 20);
  startRender(draft);
  return publicDraft(draft);
}

// Mezcla la voz limpia (voice.wav, guardada en cada render) con una canción (o ninguna)
// y reemplaza el audio de final.mp4 sin recodificar el video. Rápido (segundos).
async function mixCollageMusic(dir, duration, track) {
  const voice = path.join(dir, 'voice.wav');
  const finalFile = path.join(dir, 'final.mp4');
  const tempFile = path.join(dir, `final_music_${crypto.randomBytes(4).toString('hex')}.mp4`);
  try {
    // inputs: [0]=final.mp4 (solo su video), [1]=voice.wav, [2]=música (si hay)
    const { filter: audioFilter, musicArgs } = await musicAudioFilter(track, duration, '1:a', 2);
    await run('ffmpeg', ['-y', '-v', 'error', '-nostats', '-i', finalFile, '-i', voice, ...musicArgs, '-filter_complex', audioFilter, '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', duration.toFixed(3), '-movflags', '+faststart', tempFile]);
    const info = await probe(tempFile);
    if (Math.abs(info.duration - duration) > 0.12) throw new Error('El MP4 salió con una duración distinta');
    await fs.rename(tempFile, finalFile);
  } finally {
    await fs.rm(tempFile, { force: true });
  }
}

// Cambia (o quita) solo la música de un borrador ya renderizado, sin volver a procesar
// el video entero (es la acción que dispara el botón "Guardar música" en la revisión).
export async function applyCollageDraftMusic(id, musicName) {
  if (active.has(id)) throw new Error('Espera a que termine la operación actual antes de cambiar la música');
  const draft = await readDraftRaw(id);
  if (!draft) throw new Error('No existe ese borrador');
  if (draft.status !== 'listo') throw new Error('El video debe estar listo para cambiar la música');
  const trackName = String(musicName || '');
  const track = trackName ? await musicByName(trackName) : null;
  if (trackName && !track) throw new Error('Esa canción no está disponible');
  if ((track?.name || '') === (draft.musicName || '')) return draft;
  const dir = draftDir(id);
  try { await fs.access(path.join(dir, 'voice.wav')); } catch { throw new Error('Este video no tiene un render previo del que partir; usa "Mezclar de nuevo" primero'); }
  active.set(id, true);
  try {
    const duration = Number(draft.duration) || (await probe(path.join(dir, 'final.mp4'))).duration;
    await mixCollageMusic(dir, duration, track);
    draft.musicName = track?.name || null;
    await saveDraft(draft);
    return draft;
  } finally {
    active.delete(id);
  }
}

export async function editCollageDraft(id, { title, position, mode, images, imageScale, imageOffsetY } = {}) {
  const draft = await readDraftRaw(id);
  if (!draft) throw new Error('No existe ese borrador');
  if (['renderizando', 'en_cola'].includes(draft.status)) throw new Error('Este video se está procesando; espera a que termine.');
  if (title !== undefined) draft.title = String(title || '').slice(0, 120) || null;
  if (position && ['arriba', 'abajo'].includes(position)) draft.position = position;
  if (mode && ['fijo', 'dinamico'].includes(mode)) draft.mode = mode;
  if (imageScale !== undefined) draft.imageScale = clampImageScale(imageScale);
  if (imageOffsetY !== undefined) draft.imageOffsetY = clampImageOffsetY(imageOffsetY);
  if (Array.isArray(images) && images.length) { draft.images = images.slice(0, 24); draft.count = Math.min(draft.count, draft.images.length) || draft.count; }
  if (draft.mode === 'dinamico' && draft.images.length <= draft.count) {
    // El pool se había elegido para modo fijo (mismo tamaño que count, sin
    // imágenes de sobra); al pasar a dinámico hay que ampliarlo para que
    // haya por dónde rotar.
    const library = await listCollageImages();
    const { imageIds, warning } = chooseCollageImages({ library, words: draft.words, count: draft.count, mode: 'dinamico' });
    draft.images = imageIds;
    if (warning) draft.warning = warning;
  }
  if (draft.mode === 'dinamico' && !draft.schedule) draft.schedule = buildDynamicSchedule(draft.phrases.length ? draft.phrases[draft.phrases.length - 1].end : 20);
  startRender(draft);
  return publicDraft(draft);
}

export async function setCollageDraftState(id, state) {
  const draft = await readDraftRaw(id);
  if (!draft) throw new Error('No existe ese borrador');
  if (!['pendiente', 'aprobado', 'publicado'].includes(state)) throw new Error('Estado inválido');
  draft.approved = state === 'aprobado' || state === 'publicado';
  draft.published = state === 'publicado';
  await saveDraft(draft);
  return { approved: draft.approved, published: draft.published };
}

export async function removeCollageDraft(id) {
  if (!safeId(id)) return false;
  const dir = draftDir(id);
  const exists = await fs.stat(dir).catch(() => null);
  if (!exists) return false;
  await fs.rm(dir, { recursive: true, force: true });
  return true;
}

// Reusa el video original (sin cortes) de este borrador de collage como insumo
// de un trabajo nuevo de Talking Head normal. Se copia tal cual (sin recodificar)
// para no perder calidad; Talking Head transcribe y arma su propio plan desde
// cero, igual que con cualquier subida (espejo de /jobs/:id/send-to-collage).
export async function sendCollageDraftToTalkingHead(id) {
  const draft = await readDraftRaw(id);
  if (!draft) throw new Error('No existe ese borrador');
  const dir = draftDir(id);
  const ext = (await fs.readdir(dir)).find((f) => f.startsWith('input.'))?.split('.').pop() || 'mp4';
  const sourcePath = path.join(dir, `input.${ext}`);
  try { await fs.access(sourcePath); } catch { throw new Error('No se encontró el video original de este borrador'); }
  const { job, dir: jobDir } = await createJob({ ext: `.${ext}` });
  try {
    await fs.copyFile(sourcePath, path.join(jobDir, job.input));
    const options = { wordCard: await pickWordCardDefault() };
    await updateJob(job.id, { options, name: draft.title || null, format: 'talking-head' });
    await enqueue(job.id);
    return { id: job.id, status: 'en cola' };
  } catch (error) {
    await fs.rm(jobDir, { recursive: true, force: true });
    throw error;
  }
}
