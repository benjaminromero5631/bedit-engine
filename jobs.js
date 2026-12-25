import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { processJob, processJobRaw, rerenderJob, renderRawVersion } from './pipeline.js';
import { concatClips } from './media.js';
import { zernioEnabled, scheduleVideo, autoCaption } from './zernio.js';

export const DATA = process.env.DATA_DIR || '/data';
export const JOBS = path.join(DATA, 'jobs');
export const MUSIC = path.join(DATA, 'music');
export const BROLL = path.join(DATA, 'broll');
const STATE = path.join(DATA, 'state.json');
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS || 7);

export async function initDirs() { await fs.mkdir(JOBS, { recursive: true }); await fs.mkdir(MUSIC, { recursive: true }); await fs.mkdir(path.join(BROLL, 'clips'), { recursive: true }); }

const queue = [];
let running = false;
const activeJobs = new Map();

const jobFile = (id) => path.join(JOBS, id, 'job.json');
export async function readJob(id) {
  if (!/^[a-f0-9]{16}$/.test(id)) return null;
  let txt;
  try { txt = await fs.readFile(jobFile(id), 'utf8'); } catch { return null; }
  try { return JSON.parse(txt); } catch {}
  // job.json dañado por dos escrituras simultáneas (basura al final): se rescata el JSON válido más largo
  for (let i = txt.lastIndexOf('}'); i > 0; i = txt.lastIndexOf('}', i - 1)) {
    try { const j = JSON.parse(txt.slice(0, i + 1)); if (j && j.id === id) { fs.writeFile(jobFile(id), JSON.stringify(j)).catch(() => {}); return j; } } catch {}
  }
  return null;
}
// escrituras de job.json en serie y atómicas (archivo temporal + rename): evita que se corrompa
const saveChain = new Map();
function saveJob(job) {
  job.updatedAt = new Date().toISOString();
  const data = JSON.stringify(job);
  const prev = saveChain.get(job.id) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const tmp = `${jobFile(job.id)}.${process.pid}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, jobFile(job.id));
  });
  saveChain.set(job.id, next);
  next.finally(() => { if (saveChain.get(job.id) === next) saveChain.delete(job.id); }).catch(() => {});
  return next;
}

export async function createJob({ ext, meta, options, callbackUrl }) {
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(JOBS, id);
  await fs.mkdir(dir, { recursive: true });
  const job = { id, status: 'subiendo', progress: 0, input: `input${ext}`, meta: meta ?? null, options: options || {}, callbackUrl: callbackUrl || null, createdAt: new Date().toISOString() };
  await saveJob(job);
  return { job, dir };
}

export async function updateJob(id, patch) {
  const job = await readJob(id);
  Object.assign(job, patch);
  await saveJob(job);
  return job;
}

/** Aviso de aprobado (webhook de n8n → Drive). Con gancho se manda recién cuando termina la exportación final. */
export async function fireApproveHook(id, job) {
  scheduleInZernio(id).catch((e) => console.error('zernio falló', e.message));
  const hook = process.env.APPROVE_WEBHOOK;
  if (!hook) return;
  try { await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: job.name, resultUrl: `/jobs/${id}/result` }), signal: AbortSignal.timeout(15000) }); }
  catch (e) { console.error('approve webhook falló', e.message); }
}

/** Programa el video aprobado en Zernio (Instagram + TikTok) una sola vez. */
async function scheduleInZernio(id) {
  if (!zernioEnabled()) return;
  await new Promise((r) => setTimeout(r, 3000));   // deja que termine de guardarse el job tras la exportación final
  const job = await readJob(id);
  if (!job || job.zernio?.postId || job.zernio?.status === 'programando') return;
  await updateJob(id, { zernio: { status: 'programando' } });
  try {
    let caption = (job.caption || '').trim();
    const soloTikTok = Array.isArray(job.platforms) && job.platforms.length && job.platforms.every((x) => x === 'tiktok');
    if (!caption && !soloTikTok) {   // sin texto escrito a mano: se arma solo con las primeras frases del video
      try { caption = autoCaption(JSON.parse(await fs.readFile(path.join(JOBS, id, 'project.json'), 'utf8'))); } catch (e) { console.error('autoCaption falló', e.message); }
      if (caption) await updateJob(id, { caption });
    }
    const r = await scheduleVideo({ file: path.join(JOBS, id, 'final.mp4'), caption, publishNow: !!job.publishNow, only: job.platforms || null, at: job.scheduleAt || null, draft: !!job.tiktokDraft });
    await updateJob(id, { published: true, zernio: { status: 'programado', ...r } });   // sale de "Listos" a "Publicados" para no repetirlo
    const hora = new Date(r.scheduledFor).toLocaleString('es-CL', { timeZone: process.env.ZERNIO_TZ || 'America/Santiago', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    await notifyPhone({ title: 'Programado: ' + job.name, body: hora + ' · ' + r.platforms.join(' + '), tags: 'calendar' });
  } catch (e) {
    await updateJob(id, { zernio: { status: 'error', error: String(e.message).slice(0, 300) } });
    await notifyPhone({ title: 'No se pudo programar: ' + job.name, body: String(e.message).slice(0, 200), tags: 'warning' });
  }
}

export async function enqueue(id, kind = 'process', project = null) {
  const job = await readJob(id);
  job.kind = kind;
  if (kind === 'raw') {
    // No se toca job.status/progress/error del video principal: la versión cruda
    // corre aparte y su estado vive solo en job.raw.
    job.raw = { status: 'procesando', phase: 'en cola', progress: 0, error: null };
  } else {
    job.status = 'en cola'; job.progress = 0; job.error = null;
    job.lastRenderCancelled = false;
  }
  if (project) await fs.writeFile(path.join(JOBS, id, 'project_in.json'), JSON.stringify(project));
  await saveJob(job);
  queue.push(id);
  pump();
  return job;
}

export async function cancelJob(id) {
  const job = await readJob(id);
  if (!job) return { ok: false, status: 404, error: 'No existe ese trabajo' };
  if (job.kind === 'raw') {
    // La versión cruda es un sub-proceso aparte: cancelarla nunca toca el estado del
    // video principal (job.status/progress), solo su propio job.raw.
    const active = activeJobs.get(id);
    if (active) { active.controller.abort(); return { ok: true, status: 202, job }; }
    const queuedAt = queue.indexOf(id);
    if (queuedAt >= 0) queue.splice(queuedAt, 1);
    job.raw = { status: 'error', error: 'Cancelado por el usuario', updatedAt: new Date().toISOString() };
    await saveJob(job);
    return { ok: true, status: 200, job };
  }
  if (!['en cola', 'analizando', 'transcribiendo', 'renderizando', 'cancelando'].includes(job.status)) {
    return { ok: false, status: 409, error: 'Este video no tiene un proceso que se pueda cancelar' };
  }
  const active = activeJobs.get(id);
  if (active) {
    if (job.status !== 'cancelando') { job.status = 'cancelando'; job.cancelRequested = true; await saveJob(job); }
    active.controller.abort();
    return { ok: true, status: 202, job };
  }
  const queuedAt = queue.indexOf(id);
  if (queuedAt >= 0) queue.splice(queuedAt, 1);
  job.status = job.kind === 'rerender' ? 'listo' : 'error';
  job.progress = job.kind === 'rerender' ? 1 : job.progress;
  job.error = job.kind === 'rerender' ? null : 'Proceso cancelado por el usuario';
  job.lastRenderCancelled = job.kind === 'rerender';
  await saveJob(job);
  return { ok: true, status: 200, job };
}

// ── música: pista fija por defecto, con rotación como respaldo si no hay default ──
async function readState() {
  try { return JSON.parse(await fs.readFile(STATE, 'utf8')); } catch { return {}; }
}
async function writeState(st) { await fs.writeFile(STATE, JSON.stringify(st)); }

export async function listMusic() {
  const names = (await fs.readdir(MUSIC)).filter((n) => /\.(mp3|m4a|wav|aac|ogg|flac)$/i.test(n)).sort();
  return names;
}
export async function getDefaultMusic() {
  const st = await readState();
  return st.defaultMusic || null;
}
export async function setDefaultMusic(name) {
  const st = await readState();
  st.defaultMusic = name || null;
  await writeState(st);
  return st.defaultMusic;
}
export async function pickMusic() {
  if (process.env.MUSIC === 'off') return null;
  const names = await listMusic();
  if (!names.length) return null;
  const st = await readState();
  if (st.defaultMusic && names.includes(st.defaultMusic)) {
    return { path: path.join(MUSIC, st.defaultMusic), name: st.defaultMusic };
  }
  // al azar, sin repetir la última pista usada
  const pool = names.length > 1 ? names.filter((n) => n !== st.lastMusic) : names;
  const pick = pool[Math.floor(Math.random() * pool.length)];
  await writeState({ ...st, lastMusic: pick });
  return { path: path.join(MUSIC, pick), name: pick };
}
// ── tarjetas de palabra: reparto automático al subir (60% con la edición, 40% modo crudo) ──
// Usa un acumulador persistido (como la rotación de música) para que, viendo varios videos
// seguidos, salga bien repartido (6 de cada 10) en vez de depender de un sorteo al azar.
export async function pickWordCardDefault(ratio = 0.6) {
  const st = await readState();
  let acc = (st.wcAcc ?? 0) + ratio;
  let enabled = false;
  if (acc >= 1) { acc -= 1; enabled = true; }
  await writeState({ ...st, wcAcc: acc });
  return enabled;
}

export async function musicByName(name) {
  if (!name) return null;
  const f = path.join(MUSIC, path.basename(name));
  return fssync.existsSync(f) ? { path: f, name: path.basename(name) } : null;
}

async function notify(job) {
  if (!job.callbackUrl) return;
  const body = JSON.stringify({ id: job.id, status: job.status, error: job.error || null, meta: job.meta, stats: job.stats || null,
    resultUrl: `/jobs/${job.id}/result`, projectUrl: `/jobs/${job.id}/project` });
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(job.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(20000) });
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 5000 * (i + 1)));
  }
  console.error('No se pudo avisar al callback de', job.id);
}

/** Envío genérico a ntfy. Solo si existe NTFY_TOPIC en el entorno. */
export async function notifyPhone({ title, body, tags = '', click }) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) return;
  const base = process.env.PUBLIC_URL || 'https://godkeys-bedit-engine.djq22s.easypanel.host';
  try {
    await fetch('https://ntfy.sh/' + encodeURIComponent(topic), {
      method: 'POST', body, signal: AbortSignal.timeout(15000),
      headers: { Title: title, Tags: tags, Click: click || (base + '/review') },
    });
  } catch (e) { console.error('ntfy falló', e.message); }
}

/** Aviso al celular (ntfy) cuando un trabajo termina. Solo si existe NTFY_TOPIC en el entorno. */
export async function push(job) {
  const ok = job.status === 'listo';
  const body = (job.name || job.id) + (ok ? '' : ': ' + String(job.error || 'error').slice(0, 150));
  await notifyPhone({ title: ok ? 'Video listo para revisar' : 'Fallo un video', body, tags: ok ? 'white_check_mark' : 'warning' });
}

/** Cuenta videos aprobados y sin publicar (Talking Head + Frase/B-roll + lo que agregue
 * `extraCount`, p.ej. clips de Conversación), para el recordatorio periódico. */
export async function countPendingApprovals(listPhraseDrafts, extraCount) {
  let count = 0;
  for (const id of await fs.readdir(JOBS)) {
    const job = await readJob(id);
    if (job && job.approved && !job.published && !job.deleted) count++;
  }
  if (listPhraseDrafts) {
    for (const d of await listPhraseDrafts()) {
      if (d.approved && !d.published) count++;
    }
  }
  if (extraCount) count += await extraCount();
  return count;
}

async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const id = queue.shift();
    const controller = new AbortController();
    activeJobs.set(id, { controller });
    const job = await readJob(id);
    if (!job) { activeJobs.delete(id); continue; }
    const dir = path.join(JOBS, id);
    // La versión cruda (job.kind === 'raw') es un sub-render aparte: su progreso vive en
    // job.raw, no en job.status/job.progress, para no hacer pensar al resto de la UI que el
    // video principal (ya listo) se está volviendo a procesar.
    const setStatus = job.kind === 'raw'
      ? (status, progress) => { if (controller.signal.aborted) return; job.raw = { ...(job.raw || {}), status: 'procesando', phase: status, progress: Math.round(progress * 1000) / 1000 }; saveJob(job).catch(() => {}); }
      : (status, progress) => { if (controller.signal.aborted) return; job.status = status; job.progress = Math.round(progress * 1000) / 1000; saveJob(job).catch(() => {}); };
    try {
      if (controller.signal.aborted) throw Object.assign(new Error('Proceso cancelado'), { name: 'AbortError' });
      setStatus('analizando', 0.01);
      const input = path.join(dir, job.input);
      if (job.kind === 'join') {
        // "Unir clips en un video nuevo": juntar los clips también pasa por esta misma cola
        // (un trabajo a la vez), para no competir por CPU con otro video que se esté
        // uniendo o procesando al mismo tiempo. Después de unirlos sigue como un video
        // normal de Talking Head (cae en el "else" de más abajo).
        setStatus('uniendo clips', 0.01);
        await concatClips(job.joinClips.map((rel) => path.join(dir, rel)), input);
        await fs.rm(path.join(dir, 'clips'), { recursive: true, force: true });
      }
      let music = job.options.music === false ? null : (await musicByName(job.options.musicName || (job.kind === 'rerender' ? job.stats?.musicName : null))) || (await pickMusic());
      if (music && Number(job.options.musicStart) > 0) music = { ...music, start: Number(job.options.musicStart) };
      if (music && Number(job.options.musicBelow) > 0) music = { ...music, below: Number(job.options.musicBelow) };
      let stats;
      if (job.kind === 'rerender') {
        const project = JSON.parse(await fs.readFile(path.join(dir, 'project_in.json'), 'utf8'));
        stats = await rerenderJob({ dir, input, project, music, setStatus, signal: controller.signal, quality: job.options.finalRender ? 'final' : 'preview' });
      } else if (job.kind === 'raw') {
        const project = JSON.parse(await fs.readFile(path.join(dir, 'project.json'), 'utf8'));
        stats = await renderRawVersion({ dir, input, project, music, setStatus, signal: controller.signal });
      } else if (job.kind === 'join') {
        // Video subido directo al sistema (no por Drive, "Unir clips"): se procesa siempre
        // crudo (solo cortes, sin subtítulos/tarjetas/zoom) y ese resultado es el final.mp4
        // normal del job, así que sí se avisa y se empuja a Drive como cualquier video listo.
        stats = await processJobRaw({ dir, input, options: job.options, music, setStatus, signal: controller.signal });
      } else {
        stats = await processJob({ dir, input, options: job.options, music, setStatus, signal: controller.signal });
      }
      if (job.kind === 'raw') {
        delete stats.file;
        job.raw = { status: 'listo', error: null, stats, updatedAt: new Date().toISOString() };
      } else {
        job.stats = stats; job.status = 'listo'; job.progress = 1; job.error = null;
        if (stats.quality === 'final' && job.options.finalRender) {     // exportación final terminada: ahora sí se avisa y pasa a Drive
          job.options = { ...job.options, finalRender: false };
          if (job.pendingHook) { job.pendingHook = false; fireApproveHook(id, job).catch(() => {}); }
        }
        job.lastRenderCancelled = false;
        delete job.stats.file;
      }
    } catch (e) {
      console.error('Job', id, 'falló:', e.message);
      if (job.kind === 'raw') {
        job.raw = { status: 'error', error: controller.signal.aborted ? 'Cancelado por el usuario' : String(e.message).slice(0, 1500), updatedAt: new Date().toISOString() };
      } else if (controller.signal.aborted) {
        job.status = job.kind === 'rerender' ? 'listo' : 'error';
        job.progress = job.kind === 'rerender' ? 1 : job.progress;
        job.error = job.kind === 'rerender' ? null : 'Proceso cancelado por el usuario';
        job.lastRenderCancelled = job.kind === 'rerender';
      } else { job.status = 'error'; job.error = String(e.message).slice(0, 1500); }
    }
    activeJobs.delete(id);
    await saveJob(job);
    if (job.kind !== 'raw' && !job.lastRenderCancelled) { await notify(job); await push(job); }
  }
  running = false;
}

/** Al reiniciar: re-encola lo que quedó a medias. */
export async function recover() {
  for (const id of await fs.readdir(JOBS)) {
    const job = await readJob(id);
    if (!job) continue;
    if (['en cola', 'analizando', 'transcribiendo', 'renderizando'].includes(job.status)) { queue.push(id); }
  }
  pump();
}

export async function cleanup() {
  const limit = Date.now() - RETENTION_DAYS * 86400000;
  for (const id of await fs.readdir(JOBS)) {
    try {
      const st = await fs.stat(path.join(JOBS, id));
      if (st.mtimeMs < limit) await fs.rm(path.join(JOBS, id), { recursive: true, force: true });
    } catch {}
  }
}
