import { keepFromCuts, frameDb } from './core/cuts.js';
import { editJob, strengthenJobCuts, updateHookProject } from './pipeline.js';
import { applyMusicOnly, quantizeKeep } from './render.js';
import { probe, run } from './media.js';
import { REVIEW_HTML } from './review.js';
import { HOOK_SECONDS, detectHook } from './hookRender.js';
import { PHRASE_BROLL_HTML } from './phraseBrollReview.js';
import { CONVERSACION_HTML } from './conversacionReview.js';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Busboy from 'busboy';
import { zernioEnabled } from './zernio.js';
import { fireApproveHook, initDirs, createJob, updateJob, enqueue, cancelJob, readJob, recover, cleanup, listMusic, musicByName, getDefaultMusic, setDefaultMusic, pickMusic, pickWordCardDefault, push, notifyPhone, countPendingApprovals, JOBS, MUSIC, BROLL } from './jobs.js';
import { addBroll, brollFile, deleteBroll, listBroll, suggestBroll } from './broll.js';
import { initPhraseBroll, listPhraseClips, phraseClipFile, addPhraseClip, phraseFileDigest, updatePhraseClipTags, updatePhraseClipTagsBatch, deletePhraseClip, createPhraseDraft, listPhraseDrafts, publishPhraseDraft, getPhraseDraft, phraseDraftBaseFile, editPhraseDraft, editQueuedPhrase, applyPhraseDraftMusic, applyPhraseDraftTypography, regeneratePhraseDraft, setPhraseDraftState, removePhraseDraft, phraseDraftFile } from './phraseBroll.js';
import { initConversacion, listConversacionSources, getConversacionSource, conversacionCleanFile, conversacionClipFile, createConversacionSource, addConversacionClip, updateConversacionClip, removeConversacionClip, swapConversacionSpeakerColors, setConversacionPhraseSpeaker, startConversacionClipsRender, setConversacionClipState, removeConversacionSource, countConversacionPendingApprovals } from './conversacion.js';

const TOKEN = process.env.BEDIT_TOKEN;
if (!TOKEN || TOKEN.length < 16) { console.error('Falta BEDIT_TOKEN (mínimo 16 caracteres)'); process.exit(1); }
const PORT = Number(process.env.PORT || 8080);
const PHRASE_BROLL_ROOT = path.join(process.env.DATA_DIR || '/data', 'phrase-broll');
const CONVERSACION_ROOT = path.join(process.env.DATA_DIR || '/data', 'conversacion');
const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const FONT_DIR = fs.existsSync(path.join(APP_DIR, '../fonts')) ? path.join(APP_DIR, '../fonts') : APP_DIR;

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const authed = (req) => {
  const h = req.headers.authorization || '';
  let t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!t) { try { t = new URL(req.url, 'http://x').searchParams.get('t') || ''; } catch {} }
  const a = Buffer.from(t), b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const readBody = (req, max = 20e6) => new Promise((resolve, reject) => {
  const parts = []; let n = 0;
  req.on('data', (d) => { n += d.length; if (n > max) { reject(new Error('Cuerpo demasiado grande')); req.destroy(); } else parts.push(d); });
  req.on('end', () => resolve(Buffer.concat(parts)));
  req.on('error', reject);
});

/** Recibe un multipart: guarda el archivo del campo `field` en `target` y devuelve los demás campos. */

/** Corta el principio de una pista (permanente): deja el audio desde `start` segundos. Mantiene el formato. */
async function trimTrackFile(file, start, end = 0) {
  const ext = (path.extname(file) || '.mp3').slice(1).toLowerCase();
  const codec = { mp3: ['-c:a', 'libmp3lame', '-q:a', '2'], m4a: ['-c:a', 'aac', '-b:a', '192k'], aac: ['-c:a', 'aac', '-b:a', '192k'], wav: ['-c:a', 'pcm_s16le'], ogg: ['-c:a', 'libvorbis', '-q:a', '6'], flac: ['-c:a', 'flac'] }[ext] || ['-c:a', 'libmp3lame', '-q:a', '2'];
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  const dur = Number(stdout.toString().trim());
  if (!Number.isFinite(dur) || start >= dur - 5) throw new Error('El inicio queda muy cerca del final de la canción');
  if (end && end <= start + 4) throw new Error('El final debe quedar después del inicio');
  const endAt = end && end < dur ? end : 0;
  const tmp = path.join(path.dirname(file), `.trim-${crypto.randomBytes(4).toString('hex')}.${ext}`);
  try {
    await run('ffmpeg', ['-y', '-v', 'error', '-ss', String(start), '-i', file, ...(endAt ? ['-t', String(endAt - start)] : []), '-vn', '-map_metadata', '-1', ...codec, tmp]);
    await fsp.rename(tmp, file);
  } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
}
const pickStart = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, 3600) : 0; };

function receiveFile(req, target, field, maxFileSize = 3e9) {
  return new Promise((resolve, reject) => {
    const bb = Busboy({ headers: req.headers, limits: { fileSize: maxFileSize, files: 1 } });
    const fields = {}; let pending = null; let filename = null; let tooBig = false;
    bb.on('field', (k, v) => { fields[k] = v; });
    bb.on('file', (name, stream, info) => {
      if (name !== field) { stream.resume(); return; }
      filename = info.filename;
      const ws = fs.createWriteStream(target);
      stream.on('limit', () => { tooBig = true; });
      stream.pipe(ws);
      pending = new Promise((r, j) => { ws.on('finish', r); ws.on('error', j); });
    });
    bb.on('close', async () => {
      try { await pending; if (!pending) throw new Error(`Falta el archivo (campo "${field}")`); if (tooBig) throw new Error('Archivo demasiado grande'); resolve({ fields, filename }); }
      catch (e) { reject(e); }
    });
    bb.on('error', reject);
    req.pipe(bb);
  });
}


/** Recibe dos archivos con nombre (campos del formulario) directo a disco: { campo: ruta destino }. */
function receiveNamedFiles(req, targets, maxFileSize = 3e9) {
  return new Promise((resolve, reject) => {
    const bb = Busboy({ headers: req.headers, limits: { fileSize: maxFileSize, files: Object.keys(targets).length } });
    const fields = {}, names = {}, pendings = []; let tooBig = false;
    bb.on('field', (k, v) => { fields[k] = v; });
    bb.on('file', (name, stream, info) => {
      if (!targets[name]) { stream.resume(); return; }
      names[name] = info.filename;
      const ws = fs.createWriteStream(targets[name]);
      stream.on('limit', () => { tooBig = true; });
      stream.pipe(ws);
      pendings.push(new Promise((r, j) => { ws.on('finish', r); ws.on('error', j); }));
    });
    bb.on('close', async () => {
      try {
        await Promise.all(pendings);
        for (const k of Object.keys(targets)) if (!names[k]) throw new Error(`Falta el archivo "${k}"`);
        if (tooBig) throw new Error('Archivo demasiado grande');
        resolve({ fields, names });
      } catch (e) { reject(e); }
    });
    bb.on('error', reject);
    req.pipe(bb);
  });
}

/** Recibe varios archivos bajo el mismo campo (para unir clips de una misma toma en un video). */
function receiveFiles(req, dir, field, maxFileSize = 500 * 1024 * 1024, maxFiles = 8) {
  return new Promise((resolve, reject) => {
    const bb = Busboy({ headers: req.headers, limits: { fileSize: maxFileSize, files: maxFiles } });
    const fields = {}; const pendings = []; let tooBig = false; let tooMany = false; let i = 0;
    bb.on('field', (k, v) => { fields[k] = v; });
    bb.on('filesLimit', () => { tooMany = true; });
    bb.on('file', (name, stream, info) => {
      if (name !== field) { stream.resume(); return; }
      const idx = i++;
      const ext = path.extname(info.filename || '') || '.mov';
      const target = path.join(dir, `clip_${String(idx).padStart(2, '0')}${ext}`);
      const ws = fs.createWriteStream(target);
      stream.on('limit', () => { tooBig = true; });
      stream.pipe(ws);
      pendings.push(new Promise((res2, rej2) => { ws.on('finish', () => res2({ path: target, filename: info.filename })); ws.on('error', rej2); }));
    });
    bb.on('close', async () => {
      try {
        const files = await Promise.all(pendings);
        if (tooMany) throw new Error(`Puedes unir como máximo ${maxFiles} clips por video`);
        if (!files.length) throw new Error(`Faltan los archivos (campo "${field}")`);
        if (tooBig) throw new Error('Algún clip es demasiado grande');
        resolve({ fields, files });
      } catch (e) { reject(e); }
    });
    bb.on('error', reject);
    req.pipe(bb);
  });
}

/** Recibe el cuerpo crudo (sin multipart) de una parte de una subida en pedazos y lo escribe
 * directo a disco (sin acumularlo en memoria). */
function receiveRaw(req, target, max) {
  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(target);
    let n = 0, tooBig = false, settled = false;
    const fail = (e) => { if (settled) return; settled = true; ws.destroy(); reject(e); };
    req.on('data', (d) => { n += d.length; if (n > max) { tooBig = true; fail(new Error('Esa parte es demasiado grande')); req.destroy(); } });
    req.on('aborted', () => fail(new Error('Subida interrumpida')));
    req.on('error', fail);
    ws.on('error', fail);
    ws.on('finish', () => { if (!settled && !tooBig) { settled = true; resolve(); } });
    req.pipe(ws);
  });
}

function streamFile(req, res, file, type, name, disposition = 'attachment') {
  let st;
  try { st = fs.statSync(file); } catch { return send(res, 404, { error: 'No existe' }); }
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  const head = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'content-disposition': `${disposition}; filename="${name}"` };
  if (range) {
    const a = range[1] ? Number(range[1]) : 0, b = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    res.writeHead(206, { ...head, 'content-range': `bytes ${a}-${b}/${st.size}`, 'content-length': b - a + 1 });
    fs.createReadStream(file, { start: a, end: b }).pipe(res);
  } else {
    res.writeHead(200, { ...head, 'content-length': st.size });
    fs.createReadStream(file).pipe(res);
  }
}

/** Con gancho, el video que se revisa es la vista previa 720p: al aprobar se exporta en máxima calidad y recién ahí se avisa. */
async function approveJob(id, job, extra = {}) {
  if (job.stats?.quality === 'preview') {
    let project;
    try { project = JSON.parse(await fsp.readFile(path.join(JOBS, id, 'project.json'), 'utf8')); }
    catch { project = null; }
    if (project?.hook) {
      await updateJob(id, { ...extra, approved: true, pendingHook: true, options: { ...job.options, finalRender: true } });
      await enqueue(id, 'rerender', project);
      return 'exportando';
    }
  }
  const fresh = await updateJob(id, { ...extra, approved: true });
  await fireApproveHook(id, fresh || job);
  return 'aprobado';
}

const pickPlatforms = (a) => { const l = (Array.isArray(a) ? a : []).filter((x) => ['instagram', 'tiktok'].includes(x)); return l.length ? l : null; };
const pickAt = (v) => (/^(\d{4}-\d{2}-\d{2}[ T])?\d{1,2}:\d{2}$/.test(String(v || '')) ? String(v) : null);
const safeName = (s) => String(s || 'video').replace(/\.[^.]+$/, '').replace(/[^\w\-. áéíóúñÁÉÍÓÚÑ]/g, '_').slice(0, 80);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/health') return send(res, 200, { ok: true });
    if (p === '/assets/montserrat-latin-variable.woff2' && req.method === 'GET') return streamFile(req, res, path.join(FONT_DIR, 'montserrat-latin-variable.woff2'), 'font/woff2', 'montserrat-latin-variable.woff2', 'inline');
    if (p === '/review' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(REVIEW_HTML); }
    if (p === '/phrase-broll' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PHRASE_BROLL_HTML); }
    if (p === '/conversacion' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(CONVERSACION_HTML); }
    if (!authed(req)) return send(res, 401, { error: 'No autorizado' });

    // ── Frase + B-roll: biblioteca, borradores y render propios, aislados de /jobs y /broll ──
    if (p === '/phrase-broll/library' && req.method === 'GET') return send(res, 200, { clips: await listPhraseClips() });
    if (p === '/phrase-broll/library/tags' && req.method === 'PATCH') {
      let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
      try { return send(res, 200, await updatePhraseClipTagsBatch(body.clips)); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (p === '/phrase-broll/library' && req.method === 'POST') {
      const temp = path.join(PHRASE_BROLL_ROOT, 'library', `.upload-${crypto.randomBytes(6).toString('hex')}`);
      let converted;
      try {
        const uploaded = await receiveFile(req, temp, 'file', 150 * 1024 * 1024);
        const sourceName = uploaded.filename || '';
        if (!/\.(mp4|mov|m4v|webm)$/i.test(sourceName)) throw new Error('Sube un video MP4, MOV o WebM');
        const sourceHash = await phraseFileDigest(temp);
        const original = await probe(temp);
        if (original.duration < 1 || original.duration > 60) throw new Error('Cada B-roll debe durar entre 1 segundo y 1 minuto');
        let tags;
        try { tags = JSON.parse(uploaded.fields.tags || '[]'); } catch { throw new Error('Las etiquetas no tienen un formato válido'); }
        if (!Array.isArray(tags) || !tags.some((x) => String(x).trim())) throw new Error('Agrega al menos una etiqueta a este video');
        converted = path.join(PHRASE_BROLL_ROOT, 'library', 'clips', `normalized-${crypto.randomBytes(6).toString('hex')}.mp4`);
        await run('ffmpeg', ['-y', '-v', 'error', '-i', temp, '-an', '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', converted]);
        const info = await probe(converted);
        const clip = await addPhraseClip({ filename: converted, tags, info, sourceHash });
        converted = null;
        await fsp.rm(temp, { force: true });
        return send(res, 201, { ok: true, clip });
      } catch (e) {
        await fsp.rm(temp, { force: true });
        if (converted) await fsp.rm(converted, { force: true });
        return send(res, 400, { error: e.message });
      }
    }
    let phraseClipMatch = p.match(/^\/phrase-broll\/library\/([a-f0-9]{16})(?:\/(file))?$/);
    if (phraseClipMatch && phraseClipMatch[2] === 'file' && req.method === 'GET') {
      const file = await phraseClipFile(phraseClipMatch[1]);
      if (!file) return send(res, 404, { error: 'No existe ese clip' });
      return streamFile(req, res, file, 'video/mp4', `${phraseClipMatch[1]}.mp4`, 'inline');
    }
    if (phraseClipMatch && !phraseClipMatch[2] && req.method === 'PATCH') {
      let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
      try { const clip = await updatePhraseClipTags(phraseClipMatch[1], body.tags); return send(res, clip ? 200 : 404, clip ? { ok: true, clip } : { error: 'No existe ese clip' }); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (phraseClipMatch && !phraseClipMatch[2] && req.method === 'DELETE') {
      try { const removed = await deletePhraseClip(phraseClipMatch[1]); return send(res, removed ? 200 : 404, removed ? { ok: true } : { error: 'No existe ese clip' }); }
      catch (e) { return send(res, 409, { error: e.message }); }
    }
    if (p === '/phrase-broll/drafts' && req.method === 'GET') return send(res, 200, { drafts: await listPhraseDrafts(), zernioEnabled: zernioEnabled() });
    if (p === '/phrase-broll/drafts' && req.method === 'POST') {
      let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
      try { const draft = await createPhraseDraft(body.phrase, body.musicMode); return send(res, 202, { id: draft.id, status: draft.status }); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
    let phraseMusicPreview = p.match(/^\/phrase-broll\/music-preview\/(.+)$/);
    if (phraseMusicPreview && req.method === 'GET') {
      const name = path.basename(decodeURIComponent(phraseMusicPreview[1]));
      const track = await musicByName(name);
      if (!track) return send(res, 404, { error: 'Esa canción no está disponible' });
      const ext = (path.extname(track.name) || '.mp3').slice(1).toLowerCase();
      const mime = { mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac' }[ext] || 'application/octet-stream';
      return streamFile(req, res, track.path, mime, track.name, 'inline');
    }
    let phraseDraftMatch = p.match(/^\/phrase-broll\/drafts\/([a-f0-9]{16})(?:\/(result|base|edit|queue|music|typography|regenerate|state|publish))?$/);
    if (phraseDraftMatch) {
      const [, draftId, sub] = phraseDraftMatch;
      const draft = await getPhraseDraft(draftId);
      if (!draft) return send(res, 404, { error: 'No existe ese borrador' });
      if (!sub && req.method === 'GET') return send(res, 200, { draft });
      if (sub === 'result' && req.method === 'GET') {
        const file = await phraseDraftFile(draftId);
        if (!file) return send(res, 409, { error: 'El render todavía no está listo' });
        return streamFile(req, res, file, 'video/mp4', `frase-broll-${draftId}.mp4`, 'inline');
      }
      if (sub === 'base' && req.method === 'GET') {
        try { const file = await phraseDraftBaseFile(draftId); if (!file) return send(res, 409, { error: 'El video todavía no está listo' }); return streamFile(req, res, file, 'video/mp4', `frase-broll-base-${draftId}.mp4`, 'inline'); }
        catch (e) { return send(res, 500, { error: e.message }); }
      }
      if (sub === 'edit' && req.method === 'POST') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { const next = await editPhraseDraft(draftId, body); return send(res, 202, { id: next.id, status: next.status }); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'queue' && req.method === 'PATCH') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { const next = await editQueuedPhrase(draftId, body.phrase); return send(res, 200, { ok: true, id: next.id, phrase: next.phrase, status: next.status }); }
        catch (e) { return send(res, 409, { error: e.message }); }
      }
      if (sub === 'music' && req.method === 'PATCH') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { const next = await applyPhraseDraftMusic(draftId, body.musicName); return send(res, 200, { ok: true, id: next.id, musicName: next.musicName}); }
        catch (e) { return send(res, 409, { error: e.message }); }
      }
      if (sub === 'typography' && req.method === 'PATCH') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { const next = await applyPhraseDraftTypography(draftId, body); return send(res, 200, { ok: true, id: next.id, phrase: next.phrase, fontStyle: next.fontStyle, textStyle: next.textStyle, musicName: next.musicName, textBox: next.textBox || null }); }
        catch (e) { return send(res, 409, { error: e.message }); }
      }
      if (sub === 'publish' && req.method === 'POST') {
        let body = {}; try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { const next = await publishPhraseDraft(draftId, { caption: body.caption, publishNow: body.publishNow === true, platforms: pickPlatforms(body.platforms), scheduleAt: pickAt(body.scheduleAt), tiktokDraft: body.tiktokDraft === true, force: body.force === true }); return send(res, 202, { ok: true, zernio: next.zernio }); }
        catch (e) { return send(res, 409, { error: e.message }); }
      }
      if (sub === 'regenerate' && req.method === 'POST') {
        try { const next = await regeneratePhraseDraft(draftId); return send(res, 202, { id: next.id, status: next.status }); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'state' && req.method === 'POST') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { const next = await setPhraseDraftState(draftId, body.state); return send(res, 200, { ok: true, approved: next.approved, published: next.published }); }
        catch (e) { return send(res, 409, { error: e.message }); }
      }
      if (!sub && req.method === 'DELETE') {
        try { const removed = await removePhraseDraft(draftId); return send(res, removed ? 200 : 404, removed ? { ok: true } : { error: 'No existe ese borrador' }); }
        catch (e) { return send(res, 409, { error: e.message }); }
      }
    }

    // ── Formato "Conversación": subida directa, video limpio, clips marcados y su render; aislado de Talking Head y de Collage ──
    // Subida EN PARTES: el video de Conversación puede pesar varios GB (hasta 40 min), y una
    // sola subida gigante en un solo request choca con límites/timeouts del proxy (Traefik)
    // delante de la app, que no son ajustables desde Easypanel. El cliente la parte en pedazos
    // chicos (ver conversacionReview.js) y acá se van guardando y, al final, se unen en un solo
    // archivo antes de crear la fuente — cada pedazo es un request corto e independiente, así
    // que una conexión que se corta a mitad de camino solo pierde ese pedazo, no todo el video.
    const CONVERSACION_UPLOADS = path.join(CONVERSACION_ROOT, 'uploads');
    if (p === '/conversacion/upload/init' && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req, 1e6)).toString('utf8') || '{}');
        const extMatch = /\.(mp4|mov|m4v)$/i.exec(body.filename || '');
        if (!extMatch) throw new Error('Sube un video MP4 o MOV');
        const uploadId = crypto.randomBytes(8).toString('hex');
        const dir = path.join(CONVERSACION_UPLOADS, uploadId);
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ ext: extMatch[1].toLowerCase(), title: body.title || null }));
        return send(res, 200, { uploadId });
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    let chunkMatch = p.match(/^\/conversacion\/upload\/([a-f0-9]{16})\/chunk\/(\d+)$/);
    if (chunkMatch && req.method === 'PUT') {
      const dir = path.join(CONVERSACION_UPLOADS, chunkMatch[1]);
      if (!fs.existsSync(dir)) return send(res, 404, { error: 'Subida no encontrada (¿expiró o se reinició el servidor?)' });
      const part = path.join(dir, `part-${chunkMatch[2].padStart(8, '0')}`);
      try { await receiveRaw(req, part, 60e6); return send(res, 200, { ok: true }); }
      catch (e) { await fsp.rm(part, { force: true }); return send(res, 400, { error: e.message }); }
    }
    let finishMatch = p.match(/^\/conversacion\/upload\/([a-f0-9]{16})\/finish$/);
    if (finishMatch && req.method === 'POST') {
      const dir = path.join(CONVERSACION_UPLOADS, finishMatch[1]);
      try {
        const body = JSON.parse((await readBody(req, 1e6)).toString('utf8') || '{}');
        const total = Number(body.totalChunks);
        if (!Number.isInteger(total) || total < 1) throw new Error('Falta totalChunks');
        const meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8'));
        const temp = path.join(CONVERSACION_ROOT, `.upload-${crypto.randomBytes(6).toString('hex')}`);
        const ws = fs.createWriteStream(temp);
        for (let i = 0; i < total; i++) {
          const partPath = path.join(dir, `part-${String(i).padStart(8, '0')}`);
          await new Promise((resolve, reject) => {
            const rs = fs.createReadStream(partPath);
            rs.on('error', () => reject(new Error(`Falta la parte ${i + 1} de ${total} (reintenta la subida)`)));
            rs.on('end', resolve);
            rs.pipe(ws, { end: false });
          });
        }
        await new Promise((resolve, reject) => { ws.on('error', reject); ws.end(resolve); });
        await fsp.rm(dir, { recursive: true, force: true });
        const source = await createConversacionSource({ filename: temp, ext: meta.ext, title: meta.title });
        return send(res, 202, { id: source.id, status: source.status });
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (p === '/conversacion/sources' && req.method === 'GET') return send(res, 200, { sources: await listConversacionSources() });
    if (p === '/conversacion/sources' && req.method === 'POST') {
      const temp = path.join(CONVERSACION_ROOT, `.upload-${crypto.randomBytes(6).toString('hex')}`);
      try {
        const uploaded = await receiveFile(req, temp, 'file', 20e9);
        const sourceName = uploaded.filename || '';
        const extMatch = /\.(mp4|mov|m4v)$/i.exec(sourceName);
        if (!extMatch) throw new Error('Sube un video MP4 o MOV');
        const source = await createConversacionSource({ filename: temp, ext: extMatch[1].toLowerCase(), title: uploaded.fields.title });
        return send(res, 202, { id: source.id, status: source.status });
      } catch (e) {
        await fsp.rm(temp, { force: true });
        return send(res, 400, { error: e.message });
      }
    }
    let conversacionMatch = p.match(/^\/conversacion\/sources\/([a-f0-9]{16})(?:\/(clean|clips|swap-colors|phrases|render-clips))?(?:\/([a-f0-9]{16}|\d+))?(?:\/(result|state|speaker))?$/);
    if (conversacionMatch) {
      const [, id, sub, subId, subSub] = conversacionMatch;
      if (!sub && req.method === 'GET') {
        const source = await getConversacionSource(id);
        return send(res, source ? 200 : 404, source ? source : { error: 'No existe esa fuente' });
      }
      if (!sub && req.method === 'DELETE') {
        await removeConversacionSource(id);
        return send(res, 200, { ok: true });
      }
      if (sub === 'clean' && req.method === 'GET') {
        const file = await conversacionCleanFile(id);
        if (!file) return send(res, 409, { error: 'El video limpio todavía no está listo' });
        return streamFile(req, res, file, 'video/mp4', `conversacion-${id}-clean.mp4`, 'inline');
      }
      if (sub === 'clips' && !subId && req.method === 'POST') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { return send(res, 201, await addConversacionClip(id, { s: Number(body.s), e: Number(body.e) })); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'clips' && subId && !subSub && req.method === 'PATCH') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { return send(res, 200, await updateConversacionClip(id, subId, { s: body.s != null ? Number(body.s) : undefined, e: body.e != null ? Number(body.e) : undefined })); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'clips' && subId && !subSub && req.method === 'DELETE') {
        try { return send(res, 200, await removeConversacionClip(id, subId)); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'clips' && subId && subSub === 'result' && req.method === 'GET') {
        const file = await conversacionClipFile(id, subId);
        if (!file) return send(res, 409, { error: 'Este clip todavía no está listo' });
        return streamFile(req, res, file, 'video/mp4', `conversacion-${id}-${subId}.mp4`, 'inline');
      }
      if (sub === 'clips' && subId && subSub === 'state' && req.method === 'POST') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { return send(res, 200, await setConversacionClipState(id, subId, body.state)); }
        catch (e) { return send(res, 409, { error: e.message }); }
      }
      if (sub === 'swap-colors' && req.method === 'POST') {
        try { return send(res, 200, { speakerColors: await swapConversacionSpeakerColors(id) }); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'phrases' && subId && subSub === 'speaker' && req.method === 'POST') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try { return send(res, 200, await setConversacionPhraseSpeaker(id, Number(subId), body.speaker)); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'render-clips' && req.method === 'POST') {
        try { return send(res, 202, await startConversacionClipsRender(id)); }
        catch (e) { return send(res, 409, { error: e.message }); }
      }
    }

    // ── música ──
    // ── biblioteca B-roll ──
    if (p === '/broll' && req.method === 'GET') return send(res, 200, { clips: await listBroll() });
    if (p === '/broll' && req.method === 'POST') {
      const tmp = path.join(BROLL, `.upload-${crypto.randomBytes(6).toString('hex')}`);
      let uploaded, converted;
      try {
        uploaded = await receiveFile(req, tmp, 'file', 150 * 1024 * 1024);
        const sourceName = uploaded.filename || '';
        if (!/\.(mp4|mov|m4v|webm)$/i.test(sourceName)) throw new Error('Sube un video MP4, MOV o WebM');
        // probe() throws a clear error when the uploaded file has no video stream.
        await probe(tmp);
        const id = crypto.randomBytes(8).toString('hex');
        converted = path.join(BROLL, 'clips', `${id}.mp4`);
        await run('ffmpeg', ['-y', '-v', 'error', '-i', tmp, '-an', '-vf', 'scale=540:960:force_original_aspect_ratio=increase,crop=540:960,setsar=1,fps=30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', converted]);
        // Some phone/MOV files report an incorrect container duration. Validate
        // the normalized MP4 that B Edit will actually store and play instead.
        const info = await probe(converted);
        if (info.duration < 0.4 || info.duration > 15) throw new Error('El clip convertido debe durar entre 0,4 y 15 segundos');
        const tags = String(uploaded.fields.tags || '').split(',').map((x) => x.trim()).filter(Boolean);
        const saved = await addBroll({ name: (uploaded.fields.name || sourceName).replace(/\.[^.]+$/, ''), tags, filename: converted, duration: info.duration });
        await fsp.rm(tmp, { force: true });
        return send(res, 201, { ok: true, clip: { ...saved, duration: info.duration } });
      } catch (e) {
        await fsp.rm(tmp, { force: true });
        if (converted) await fsp.rm(converted, { force: true });
        return send(res, 400, { error: e.message });
      }
    }
    let bm = p.match(/^\/broll\/([a-f0-9]{16})(?:\/(file))?$/);
    if (bm && bm[2] === 'file' && req.method === 'GET') {
      const file = await brollFile(bm[1]);
      if (!file) return send(res, 404, { error: 'No existe ese clip B-roll' });
      return streamFile(req, res, file, 'video/mp4', `${bm[1]}.mp4`, 'inline');
    }
    if (bm && !bm[2] && req.method === 'DELETE') {
      for (const jobId of await fsp.readdir(JOBS)) {
        for (const fileName of ['project.json', 'project_in.json']) {
          let project;
          try { project = JSON.parse(await fsp.readFile(path.join(JOBS, jobId, fileName), 'utf8')); } catch { continue; }
          if ((project.brollEvents || []).some((event) => event.clipId === bm[1])) return send(res, 409, { error: 'Este clip está aplicado o en proceso de render. Quítalo de la edición antes de borrarlo de la biblioteca.' });
        }
      }
      const deleted = await deleteBroll(bm[1]);
      return send(res, deleted ? 200 : 404, deleted ? { ok: true } : { error: 'No existe ese clip' });
    }

    if (p === '/music' && req.method === 'GET') return send(res, 200, { tracks: await listMusic(), default: await getDefaultMusic() });
    if (p === '/music' && req.method === 'POST') {
      const tmp = path.join(MUSIC, `.up-${crypto.randomBytes(4).toString('hex')}`);
      const { fields, filename } = await receiveFile(req, tmp, 'file');
      const srcName = fields.name || filename || 'pista.mp3';
      const isVideo = /\.(mp4|mov|m4v|webm)$/i.test(srcName);
      const upStart = pickStart(fields.start), upEnd = pickStart(fields.end);
      if (isVideo) {
        const name = path.basename(srcName).replace(/\.[^.]+$/, '').replace(/[^\w\-. ()áéíóúñÁÉÍÓÚÑ]/g, '_').slice(0, 80) + '.m4a';
        const dest = path.join(MUSIC, name);
        try { await run('ffmpeg', ['-y', '-v', 'error', ...(upStart ? ['-ss', String(upStart)] : []), '-i', tmp, ...(upEnd > upStart + 4 ? ['-t', String(upEnd - upStart)] : []), '-vn', '-acodec', 'aac', '-b:a', '192k', dest]); }
        catch (e) { await fsp.rm(tmp, { force: true }); return send(res, 400, { error: 'No se pudo sacar el audio de ese video' }); }
        await fsp.rm(tmp, { force: true });
        return send(res, 200, { ok: true, name });
      }
      const name = path.basename(srcName).replace(/[^\w\-. ()áéíóúñÁÉÍÓÚÑ]/g, '_');
      if (!/\.(mp3|m4a|wav|aac|ogg|flac)$/i.test(name)) { await fsp.rm(tmp, { force: true }); return send(res, 400, { error: 'Formato de música no soportado' }); }
      const destFile = path.join(MUSIC, name);
      await fsp.rename(tmp, destFile);
      if (upStart || upEnd) { try { await trimTrackFile(destFile, upStart, upEnd); } catch (e) { await fsp.rm(destFile, { force: true }); return send(res, 400, { error: e.message }); } }
      return send(res, 200, { ok: true, name });
    }
    if (p === '/music/default' && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
      if (body.name) { const t = await musicByName(body.name); if (!t) return send(res, 404, { error: 'Esa pista no existe' }); }
      const def = await setDefaultMusic(body.name || null);
      return send(res, 200, { ok: true, default: def });
    }
    if (p === '/music/default/file' && req.method === 'GET') {
      // Sirve los bytes crudos de la pista por defecto (o la que toque por rotación si no hay default),
      // para que otros servicios internos (ej: screenshare-engine) puedan descargarla y usarla al renderizar.
      const def = await getDefaultMusic();
      const track = (def ? await musicByName(def) : null) || (await pickMusic());
      if (!track) return send(res, 404, { error: 'No hay ninguna pista de música disponible' });
      const ext = (path.extname(track.name) || '.mp3').slice(1).toLowerCase();
      const mime = { mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac' }[ext] || 'application/octet-stream';
      return streamFile(req, res, track.path, mime, track.name, 'inline');
    }
    let mt = p.match(/^\/music\/(.+)\/trim$/);
    if (mt && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
      const track = await musicByName(decodeURIComponent(mt[1]));
      if (!track) return send(res, 404, { error: 'Esa pista no existe' });
      const st = pickStart(body.start), en = pickStart(body.end);
      if (!st && !en) return send(res, 400, { error: 'Marca el inicio o el final' });
      try { await trimTrackFile(track.path, st, en); } catch (e) { return send(res, 400, { error: e.message }); }
      return send(res, 200, { ok: true, name: track.name });
    }
    let m = p.match(/^\/music\/(.+)$/);
    if (m && req.method === 'DELETE') {
      const name = path.basename(decodeURIComponent(m[1]));
      await fsp.rm(path.join(MUSIC, name), { force: true });
      if ((await getDefaultMusic()) === name) await setDefaultMusic(null);
      return send(res, 200, { ok: true });
    }

    // ── trabajos ──
    if (p === '/jobs/reprocess-pending' && req.method === 'POST') {
      // Vuelve a procesar desde cero (transcripción + cortes nuevos) los videos Pendientes. No toca Listos/Publicados/Eliminados.
      const ids = (await fsp.readdir(JOBS)).sort();
      const jobs = [];
      for (const id of ids) { const j = await readJob(id); if (j) jobs.push(j); }
      jobs.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const queued = [], skipped = [];
      for (const j of jobs) {
        if (j.approved || j.published || j.deleted) continue;
        if (j.format && j.format !== 'talking-head') continue;
        if (['en cola', 'analizando', 'transcribiendo', 'cortando', 'renderizando'].includes(j.status)) { skipped.push({ id: j.id, name: j.name, reason: 'en proceso' }); continue; }
        try { await fsp.access(path.join(JOBS, j.id, j.input || 'input.mov')); } catch { skipped.push({ id: j.id, name: j.name, reason: 'sin video original' }); continue; }
        try { await fsp.rm(path.join(JOBS, j.id, 'hook_plan.json'), { force: true }); await enqueue(j.id, 'process'); queued.push({ id: j.id, name: j.name }); }
        catch (e) { skipped.push({ id: j.id, name: j.name, reason: e.message }); }
      }
      return send(res, 200, { queued, skipped });
    }
    if (p === '/jobs/hook-resort-pending' && req.method === 'POST') {
      // Sortea otras tomas del gancho (con el video del gancho de cada uno) y re-renderiza los pendientes. No toca cortes del cuerpo.
      const todo = [], skipped = [];
      for (const id of (await fsp.readdir(JOBS)).sort()) {
        const job = await readJob(id);
        if (!job || job.status !== 'listo' || job.approved || job.published || job.deleted) continue;
        try {
          const project = JSON.parse(await fsp.readFile(path.join(JOBS, id, 'project.json'), 'utf8'));
          if (!project.hook?.hookFile) { skipped.push({ id, name: job.name, reason: 'sin video de gancho aparte' }); continue; }
          todo.push({ id, name: job.name });
        } catch (e) { skipped.push({ id, name: job.name, reason: String(e.message).slice(0, 120) }); }
      }
      (async () => {
        for (const t of todo) {
          try {
            const dir = path.join(JOBS, t.id);
            const project = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8'));
            const job = await readJob(t.id);
            const hookPath = path.join(dir, project.hook.hookFile);
            const hookInfo = project.hook.hookInfo || await probe(hookPath);
            const old = JSON.stringify((project.hook.starts || []).map((x) => Math.round(x * 10)));
            let starts = null;
            for (let i = 0; i < 6 && !starts; i++) {
              const d = await detectHook({ input: hookPath, info: hookInfo, hookOnly: true });
              if (d?.ok && Array.isArray(d.starts) && d.starts.length === 3 && JSON.stringify(d.starts.map((x) => Math.round(x * 10))) !== old) starts = d.starts;
            }
            if (!starts) { console.log('[hook-resort] sin tomas nuevas para', t.id); continue; }
            const next = await updateHookProject({ dir, project, patch: { starts } });
            await updateJob(t.id, { options: { ...job.options, hook: next.hook } });
            await fsp.rm(path.join(dir, 'hook_plan.json'), { force: true });
            await enqueue(t.id, 'rerender', next);
            console.log('[hook-resort]', t.id, old, '->', JSON.stringify(starts));
          } catch (e) { console.log('[hook-resort] error', t.id, e.message); }
        }
      })();
      return send(res, 202, { ok: true, queued: todo, skipped });
    }
    if (p === '/jobs/rerender-pending' && req.method === 'POST') {
      // Vuelve a renderizar los pendientes con el código/ajustes actuales SIN tocar cortes, palabras ni tomas del gancho.
      const queued = [], skipped = [];
      for (const id of (await fsp.readdir(JOBS)).sort()) {
        const job = await readJob(id);
        if (!job || job.status !== 'listo' || job.approved || job.published || job.deleted) continue;
        const dir = path.join(JOBS, id);
        try {
          const project = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8'));
          if (!Array.isArray(project.phrases) || !Array.isArray(project.cuts)) { skipped.push({ id, name: job.name, reason: 'project.json inválido' }); continue; }
          await fsp.rm(path.join(dir, 'hook_plan.json'), { force: true });   // el gancho se rearma con las mismas tomas (color/calidad nuevos)
          await enqueue(id, 'rerender', project);
          queued.push({ id, name: job.name });
        } catch (e) { skipped.push({ id, name: job.name, reason: String(e.message).slice(0, 180) }); }
      }
      return send(res, 202, { ok: true, queued, skipped });
    }
    if (p === '/jobs/recut-pending' && req.method === 'POST') {
      const ids = (await fsp.readdir(JOBS)).sort();
      const queued = [], skipped = [];
      for (const id of ids) {
        const job = await readJob(id);
        if (!job || job.status !== 'listo' || job.approved || job.published || job.deleted) continue;
        const dir = path.join(JOBS, id);
        let project;
        try { project = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8')); }
        catch { skipped.push({ id, name: job.name, reason: 'No tiene proyecto guardado' }); continue; }
        if (!Array.isArray(project.words) || !project.words.length || !project.words[0].raw) {
          skipped.push({ id, name: job.name, reason: 'Versión antigua sin palabras editables' }); continue;
        }
        try {
          const next = await strengthenJobCuts({ dir, project, sensitivity: 'fuerte' });
          await updateJob(id, { options: { ...job.options, sensitivity: 'fuerte' } });
          await enqueue(id, 'rerender', next);
          queued.push({ id, name: job.name });
        } catch (e) { skipped.push({ id, name: job.name, reason: String(e.message).slice(0, 180) }); }
      }
      return send(res, 202, { ok: true, queued, skipped, sensitivity: 'fuerte' });
    }
    if (p === '/jobs/import' && req.method === 'POST') {
      // Registra un video ya procesado externamente (ej: pantalla compartida desde screenshare-engine)
      // directamente como 'listo', sin pasar por el pipeline de bedit.
      const { job, dir } = await createJob({ ext: '.mp4' });
      try {
        // El endpoint /result sirve final.mp4, así que guardamos el archivo con ese nombre.
        const { fields, filename } = await receiveFile(req, path.join(dir, 'final.mp4'), 'video');
        let meta = null;
        if (fields.meta) { try { meta = JSON.parse(fields.meta); } catch { meta = fields.meta; } }
        const format = fields.format || 'pantalla-compartida';
        const name = safeName(fields.name || filename);
        await updateJob(job.id, {
          meta, format, name,
          status: 'listo', progress: 1,
          input: 'final.mp4',
          kind: 'import',
          stats: {},
        });
        push({ id: job.id, name, status: 'listo' }).catch(() => {});
        return send(res, 201, { id: job.id, status: 'listo' });
      } catch (e) {
        await fsp.rm(dir, { recursive: true, force: true });
        return send(res, 400, { error: e.message });
      }
    }
    if (p === '/jobs/gancho' && req.method === 'POST') {
      // Formato nuevo: título + video del gancho (3 planos, se detectan solos) + video del cuerpo (completo).
      // Todo entra a la misma cola de jobs; de a uno se procesa. Solo 1 de cada 3 lleva tarjetas de palabra.
      const { job, dir } = await createJob({ ext: '.mov' });
      try {
        const { fields } = await receiveNamedFiles(req, { cuerpo: path.join(dir, job.input), gancho: path.join(dir, 'hook_input.mov') });
        const title = String(fields.title || '').replace(/\r/g, '').trim();
        if (!title) throw new Error('El título es obligatorio');
        const options = { hook: { title, hookFile: 'hook_input.mov' }, wordCard: await pickWordCardDefault(1 / 3) };
        await updateJob(job.id, { options, name: safeName(title.split('\n')[0]), format: 'talking-head' });
        await enqueue(job.id);
        return send(res, 202, { id: job.id, status: 'en cola' });
      } catch (e) {
        await fsp.rm(dir, { recursive: true, force: true });
        return send(res, 400, { error: e.message });
      }
    }
    if (p === '/jobs/multi' && req.method === 'POST') {
      // Une varios clips de una misma toma (subidos directo, no por Drive) en un solo video
      // de Talking Head: se pegan en el orden recibido, sin nada entre medio, y de ahí en
      // adelante es un job normal (igual que subir un solo video ya completo). El pegado en
      // sí (concatClips) se hace DENTRO de la cola de jobs.js (job.kind 'join'), no acá en el
      // momento de la subida — así, si subes un segundo conjunto de clips mientras el primero
      // todavía se está uniendo/procesando, no compiten los dos a la vez por la CPU: el
      // segundo espera su turno en la misma cola, igual que cualquier otro video.
      // Todo lo que entra por acá (subida directa, no por Drive) se procesa siempre crudo
      // (jobs.js lo detecta por job.kind === 'join'), así que no sortea tarjeta de palabra.
      const { job, dir } = await createJob({ ext: '.mov' });
      const clipsDir = path.join(dir, 'clips');
      try {
        await fsp.mkdir(clipsDir, { recursive: true });
        const { fields, files } = await receiveFiles(req, clipsDir, 'files');
        if (files.length < 2) throw new Error('Adjunta al menos 2 clips para unir');
        let options = {};
        try { options = fields.options ? JSON.parse(fields.options) : {}; } catch { throw new Error('"options" no es JSON válido'); }
        let meta = null;
        if (fields.meta) { try { meta = JSON.parse(fields.meta); } catch { meta = fields.meta; } }
        const format = fields.format || 'talking-head';
        const joinClips = files.map((f) => path.relative(dir, f.path));
        await updateJob(job.id, { options, meta, callbackUrl: fields.callbackUrl || null, name: safeName(fields.name || files[0].filename), format, joinClips });
        await enqueue(job.id, 'join');
        return send(res, 202, { id: job.id, status: 'en cola' });
      } catch (e) {
        await fsp.rm(dir, { recursive: true, force: true });
        return send(res, 400, { error: e.message });
      }
    }
    if (p === '/jobs' && req.method === 'POST') {
      const { job, dir } = await createJob({ ext: '.mov' });
      try {
        const { fields, filename } = await receiveFile(req, path.join(dir, job.input), 'video');
        let options = {};
        try { options = fields.options ? JSON.parse(fields.options) : {}; } catch { throw new Error('"options" no es JSON válido'); }
        let meta = null;
        if (fields.meta) { try { meta = JSON.parse(fields.meta); } catch { meta = fields.meta; } }
        const format = fields.format || 'talking-head';
        // Si no se especificó, reparte automáticamente ~60% de los videos con tarjetas de palabra
        // y el resto en modo crudo (solo subtítulos/zooms de siempre), repartido parejo entre tandas.
        if (format === 'talking-head' && options.wordCard === undefined) options.wordCard = await pickWordCardDefault();
        await updateJob(job.id, { options, meta, callbackUrl: fields.callbackUrl || null, name: safeName(fields.name || filename), format });
        await enqueue(job.id);
        return send(res, 202, { id: job.id, status: 'en cola' });
      } catch (e) {
        await fsp.rm(dir, { recursive: true, force: true });
        return send(res, 400, { error: e.message });
      }
    }
    if (p === '/jobs' && req.method === 'GET') {
      const out = [];
      for (const id of (await fsp.readdir(JOBS)).slice(-50)) { const j = await readJob(id); if (j) out.push({ id, status: j.status, progress: j.progress, name: j.name, label: j.label || '', approved: !!j.approved, published: !!j.published, deleted: !!j.deleted, createdAt: j.createdAt, format: j.format || 'talking-head' }); }
      return send(res, 200, { jobs: out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)) });
    }
    if (p === '/jobs/clear-deleted' && req.method === 'POST') {
      let removed = 0, skipped = 0;
      for (const id of await fsp.readdir(JOBS)) {
        const job = await readJob(id);
        if (!job?.deleted) continue;
        // No borrar una carpeta que el worker todavía pueda estar usando.
        if (!['listo', 'error'].includes(job.status)) { skipped++; continue; }
        await fsp.rm(path.join(JOBS, id), { recursive: true, force: true });
        removed++;
      }
      return send(res, 200, { ok: true, removed, skipped });
    }
    m = p.match(/^\/jobs\/([a-f0-9]{16})(?:\/(result|project|rerender|input|envelope|review|edit|approve|state|music|word-card|cancel|recut|raw|hook|label))?$/);
    if (m) {
      const [, id, sub] = m;
      const job = await readJob(id);
      if (!job) return send(res, 404, { error: 'No existe ese trabajo' });
      const dir = path.join(JOBS, id);
      if (sub === 'label' && req.method === 'POST') {
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        const label = String(body.label ?? '').replace(/\r/g, '').slice(0, 500);
        await updateJob(id, { label });
        return send(res, 200, { ok: true, label });
      }
      if (sub === 'cancel' && req.method === 'POST') {
        const result = await cancelJob(id);
        return send(res, result.status, result.ok ? { ok: true, status: result.job.status } : { error: result.error });
      }
      if (!sub && req.method === 'GET') { const { callbackUrl, ...pub } = job; return send(res, 200, pub); }
      if (!sub && req.method === 'DELETE') { await fsp.rm(dir, { recursive: true, force: true }); return send(res, 200, { ok: true }); }
      if (sub === 'result' && req.method === 'GET') {
        if (job.status !== 'listo') return send(res, 409, { error: `Aún no está listo (${job.status})` });
        return streamFile(req, res, path.join(dir, 'final.mp4'), 'video/mp4', `${job.name || id}_bedit.mp4`, 'inline');
      }
      if (sub === 'review' && req.method === 'GET') {
        const { callbackUrl, ...pub } = job;
        let project = null;
        try { project = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8')); } catch {}
        const out = { id, name: pub.name, label: pub.label || '', status: pub.status, progress: pub.progress, error: pub.error, kind: pub.kind, lastRenderCancelled: !!pub.lastRenderCancelled, approved: !!pub.approved, published: !!pub.published, deleted: !!pub.deleted, editable: false, words: [], duration: 0, manualCuts: [],
          musicOff: pub.options?.music === false, musicName: pub.options?.musicName ?? (pub.stats?.musicName ?? null), musicStart: pub.options?.musicStart || 0, musicBelow: pub.options?.musicBelow || 0, protect: [], brollEvents: [], brollClips: [], brollSuggestions: [],
          wordCardEnabled: pub.options?.wordCard !== false, raw: pub.raw || null, zernioEnabled: zernioEnabled(), zernio: pub.zernio || null, caption: pub.caption || '' };
        if (project) {
          out.duration = project.info.duration;
          out.hook = project.hook || null; out.hookError = project.hookError || null;
          out.hookOffset = project.hook ? HOOK_SECONDS : 0;
          out.protect = project.protect || [];
          out.manualCuts = project.manualCuts || [];
          const { keep: rawKeep } = keepFromCuts(project.cuts || [], project.info.duration);
          // La revisión debe usar los mismos límites por cuadro que el MP4 final.
          const { keep } = quantizeKeep(rawKeep, project.info.duration);
          out.cuts = project.cuts || [];
          out.keep = keep;
          out.outputDuration = keep.reduce((sum, k) => sum + k.e - k.s, 0);
          out.brollEvents = project.brollEvents || [];
          out.brollClips = await listBroll();
          out.brollSuggestions = suggestBroll(project.words || [], out.brollClips, keep, 3);
          const mapWord = (w) => {
            const parts = keep.map((k) => ({ k, s: Math.max(w.start, k.s), e: Math.min(w.end, k.e) }))
              .filter((x) => x.e - x.s > 0.005);
            const retained = parts.reduce((sum, x) => sum + x.e - x.s, 0);
            // Si un corte atraviesa una palabra, no la anclamos a otro instante.
            if (!parts.length || retained < (w.end - w.start) - 1 / 30) return { o: -1, oe: -1 };
            return {
              o: parts[0].k.o + parts[0].s - parts[0].k.s,
              oe: parts[parts.length - 1].k.o + parts[parts.length - 1].e - parts[parts.length - 1].k.s,
            };
          };
          const toks = [];
          (project.words || []).forEach((w, i) => {
            const mapped = mapWord(w);
            toks.push({ t: w.text || '?', start: w.start, end: w.end, i, x: w.x || 0, k: w.k ? 1 : 0, s: w.s ? 1 : 0, e: w.e ? 1 : 0, c: w.confidence ?? null,
              o: Math.round(mapped.o * 100) / 100, oe: Math.round(mapped.oe * 100) / 100 });
          });
          (project.fillers || []).forEach((f, fi) => toks.push({ t: 'eh', start: f.start, end: f.end, f: 1, fi, fk: f.k ? 1 : 0, i: -1, x: 0, s: 0, o: -1 }));
          toks.sort((a, b) => a.start - b.start);
          out.words = toks;
          out.editable = !!(project.words && project.words.length && project.words[0].raw);
        }
        return send(res, 200, out);
      }
      if (sub === 'edit' && req.method === 'POST') {
        if (['en cola', 'analizando', 'transcribiendo', 'renderizando'].includes(job.status)) return send(res, 409, { error: 'Todavía se está procesando' });
        let body;
        try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        const project = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8'));
        if (!project.words?.length || !project.words[0].raw) return send(res, 400, { error: 'Este video es de una versión anterior y no se puede editar por palabras' });
        const removed = (Array.isArray(body.removed) ? body.removed : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < project.words.length);
        const restored = (Array.isArray(body.restored) ? body.restored : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < project.words.length);
        const edits = {};
        if (body.edits && typeof body.edits === 'object') for (const [k, v] of Object.entries(body.edits)) { const n = Number(k); if (Number.isInteger(n) && n >= 0 && n < project.words.length && typeof v === 'string') edits[n] = v.slice(0, 80); }
        const times = {};
        if (body.times && typeof body.times === 'object') for (const [k, v] of Object.entries(body.times)) {
          const n = Number(k);
          if (Number.isInteger(n) && n >= 0 && n < project.words.length && v && Number.isFinite(v.start) && Number.isFinite(v.end) && v.end > v.start) {
            times[n] = { start: Math.max(0, Number(v.start)), end: Math.min(project.info.duration, Number(v.end)) };
          }
        }
        const manualCuts = [];
        if (Array.isArray(body.manualCuts)) for (const c of body.manualCuts) {
          if (c && Number.isFinite(c.s) && Number.isFinite(c.e) && c.e > c.s) {
            manualCuts.push({ s: Math.max(0, Number(c.s)), e: Math.min(project.info.duration, Number(c.e)) });
          }
        }
        const brollEvents = [];
        if (Array.isArray(body.brollEvents)) {
          if (body.brollEvents.length > 3) return send(res, 400, { error: 'Puedes usar como máximo 3 clips B-roll por reel' });
          const outDur = (project.cuts || []).length ? quantizeKeep(keepFromCuts(project.cuts, project.info.duration).keep, project.info.duration).frames / 30 : project.info.duration;
          for (const event of body.brollEvents) {
            if (!event || typeof event.clipId !== 'string' || !Number.isFinite(event.at) || !Number.isFinite(event.duration) || event.duration < 1 || event.duration > 2 || event.at < 0 || (event.sourceAt == null && event.at + event.duration > outDur) || (event.sourceAt != null && (!Number.isFinite(event.sourceAt) || event.sourceAt < 0 || event.sourceAt >= project.info.duration))) return send(res, 400, { error: 'Cada B-roll debe durar 1–2 segundos y quedar dentro del video final' });
            if (!await brollFile(event.clipId)) return send(res, 400, { error: 'Uno de los clips B-roll ya no está en la biblioteca' });
            brollEvents.push({ clipId: event.clipId, at: Math.round(event.at * 30) / 30, sourceAt: event.sourceAt == null ? null : Math.round(event.sourceAt * 30) / 30, duration: Math.round(event.duration * 30) / 30 });
          }
        }
        const protect = [];
        if (Array.isArray(body.protect)) for (const c of body.protect.slice(0, 500)) {
          if (c && Number.isFinite(c.s) && Number.isFinite(c.e) && c.e > c.s) protect.push({ s: Math.max(0, Number(c.s)), e: Math.min(project.info.duration, Number(c.e)) });
        }
        const fillersKeep = Array.isArray(body.fillersKeep) ? body.fillersKeep.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < (project.fillers || []).length) : null;
        const next = await editJob({ dir, project, removed, restored, edits, times, manualCuts, protect, brollEvents, fillersKeep });
        if (brollEvents.length) {
          const { keep: rawKeep } = keepFromCuts(next.cuts || [], project.info.duration);
          const nextKeep = quantizeKeep(rawKeep, project.info.duration).keep;
          for (const event of next.brollEvents) {
            if (event.sourceAt == null) continue;
            const segment = nextKeep.find((k) => event.sourceAt >= k.s && event.sourceAt < k.e);
            if (!segment) return send(res, 400, { error: 'Un B-roll quedó dentro de un tramo eliminado; mueve su punto en el clip fuente antes de aplicar' });
            event.at = Math.round((segment.o + event.sourceAt - segment.s) * 30) / 30;
            if (event.at + event.duration > nextKeep.reduce((sum, k) => sum + k.e - k.s, 0)) return send(res, 400, { error: 'Un B-roll quedó demasiado cerca del final después de los cortes' });
          }
          next.brollEvents.sort((a, b) => a.at - b.at);
          for (let i = 1; i < next.brollEvents.length; i++) if (next.brollEvents[i].at < next.brollEvents[i - 1].at + next.brollEvents[i - 1].duration) return send(res, 400, { error: 'Los B-roll se superponen después de los cortes; ajusta los momentos y vuelve a aplicar' });
        }
        await updateJob(id, { approved: false, published: false });
        await enqueue(id, 'rerender', next);
        return send(res, 202, { id, status: 'en cola' });
      }
      if (sub === 'hook' && req.method === 'POST') {
        if (job.status !== 'listo') return send(res, 409, { error: 'Todavía se está procesando' });
        let project;
        try { project = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8')); }
        catch { return send(res, 409, { error: 'Este video no tiene proyecto guardado' }); }
        if (!Array.isArray(project.words) || !project.words.length || !project.words[0].raw) return send(res, 400, { error: 'Versión antigua sin palabras editables' });
        let body; try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        try {
          const next = await updateHookProject({ dir, project, patch: body });
          await updateJob(id, { options: { ...job.options, hook: next.hook }, approved: false, published: false });
          await enqueue(id, 'rerender', next);
          return send(res, 202, { id, status: 'en cola' });
        } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'recut' && req.method === 'POST') {
        if (job.status !== 'listo') return send(res, 409, { error: 'Todavía se está procesando' });
        let project;
        try { project = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8')); }
        catch { return send(res, 409, { error: 'Este video no tiene proyecto guardado' }); }
        if (!Array.isArray(project.words) || !project.words.length || !project.words[0].raw) {
          return send(res, 400, { error: 'Versión antigua sin palabras editables' });
        }
        try {
          const next = await strengthenJobCuts({ dir, project, sensitivity: 'fuerte' });
          await updateJob(id, { options: { ...job.options, sensitivity: 'fuerte' }, approved: false, published: false });
          await enqueue(id, 'rerender', next);
          return send(res, 202, { id, status: 'en cola' });
        } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'raw' && req.method === 'POST') {
        // Versión aparte "cruda": solo cortes (perfil más fuerte), sin subtítulo, sin
        // tarjeta de palabra, sin zoom y sin B-roll. No reemplaza el video editado normal.
        if (job.status !== 'listo') return send(res, 409, { error: 'Todavía se está procesando' });
        let project;
        try { project = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8')); }
        catch { return send(res, 409, { error: 'Este video no tiene proyecto guardado' }); }
        if (!Array.isArray(project.words) || !project.words.length || !project.words[0].raw) {
          return send(res, 400, { error: 'Versión antigua sin palabras editables' });
        }
        await enqueue(id, 'raw');
        return send(res, 202, { id, status: 'en cola' });
      }
      if (sub === 'raw' && req.method === 'GET') {
        if (!job.raw || job.raw.status !== 'listo') return send(res, 409, { error: 'La versión cruda todavía no está lista' });
        return streamFile(req, res, path.join(dir, 'raw.mp4'), 'video/mp4', `${job.name || id}_crudo.mp4`, 'inline');
      }
      if (sub === 'word-card' && req.method === 'POST') {
        if (['en cola', 'analizando', 'transcribiendo', 'renderizando'].includes(job.status)) return send(res, 409, { error: 'Todavía se está procesando' });
        let body;
        try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        const enabled = !!body.enabled;
        let project;
        try { project = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8')); } catch { return send(res, 409, { error: 'Este video todavía no tiene un proyecto para re-renderizar' }); }
        const next = {
          ...project,
          options: { ...project.options, wordCard: enabled },
          // rerenderJob siempre recalcula las ráfagas desde cero (no reusa esto); lo que de
          // verdad prende/apaga la tarjeta es options.wordCard de abajo.
          wordCardEvents: enabled ? null : [],
        };
        // También en job.options para que el botón (que lee el estado desde el job) muestre lo correcto.
        await updateJob(id, { approved: false, published: false, options: { ...job.options, wordCard: enabled } });
        await enqueue(id, 'rerender', next);
        return send(res, 202, { id, status: 'en cola' });
      }
      if (sub === 'music' && req.method === 'POST') {
        if (job.status !== 'listo') return send(res, 409, { error: 'Aún no está listo' });
        let body;
        try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        const outDur = job.stats?.duration;
        if (!Number.isFinite(outDur)) return send(res, 409, { error: 'Falta la duración del render anterior' });
        let music = null;
        const name = body.musicName === undefined ? undefined : (body.musicName || null);
        if (name) { music = await musicByName(name); if (!music) return send(res, 404, { error: 'Esa pista no existe' }); }
        const startRaw = Number(body.musicStart);
        const musicStart = name && Number.isFinite(startRaw) && startRaw > 0 ? Math.min(startRaw, 3600) : 0;
        if (music && musicStart) music = { ...music, start: musicStart };
        const belowRaw = body.musicBelow === undefined ? Number(job.options?.musicBelow) : Number(body.musicBelow);
        const musicBelow = name && Number.isFinite(belowRaw) && belowRaw > 0 ? Math.max(10, Math.min(45, belowRaw)) : 0;
        if (music && musicBelow) music = { ...music, below: musicBelow };
        try { await applyMusicOnly({ dir, outDur, music }); }
        catch (e) { return send(res, 500, { error: e.message }); }
        const nextOptions = { ...job.options, musicName: name || undefined, music: name ? true : false, musicStart: musicStart || undefined, musicBelow: musicBelow || undefined };
        if (!musicBelow) delete nextOptions.musicBelow;
        if (!name) delete nextOptions.musicName;
        if (!musicStart) delete nextOptions.musicStart;
        await updateJob(id, { options: nextOptions, stats: { ...job.stats, musicName: music?.name || null } });
        return send(res, 200, { ok: true, musicName: music?.name || null });
      }
      if (sub === 'state' && req.method === 'POST') {
        let body;
        try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        const st = body.state;
        if (!['pendiente', 'aprobado', 'publicado', 'eliminado'].includes(st)) return send(res, 400, { error: 'Estado no válido' });
        if (['aprobado', 'publicado'].includes(st) && job.status !== 'listo') return send(res, 409, { error: 'Aún no está listo' });
        if (st === 'aprobado') { const caption = typeof body.caption === 'string' ? body.caption.slice(0, 2200) : (job.caption || ''); const r = await approveJob(id, job, { published: false, deleted: false, caption, publishNow: body.publishNow === true, platforms: pickPlatforms(body.platforms), scheduleAt: pickAt(body.scheduleAt), tiktokDraft: body.tiktokDraft === true, ...(body.force === true ? { zernio: null } : {}) }); return send(res, 200, { ok: true, state: st, exporting: r === 'exportando' }); }
        await updateJob(id, { approved: ['aprobado', 'publicado'].includes(st), published: st === 'publicado', deleted: st === 'eliminado' });
        return send(res, 200, { ok: true, state: st });
      }
      if (sub === 'approve' && req.method === 'POST') {
        if (job.status !== 'listo') return send(res, 409, { error: 'Aún no está listo' });
        let ab = {}; try { ab = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { /* sin cuerpo */ }
        const r = await approveJob(id, job, { published: false, caption: typeof ab.caption === 'string' ? ab.caption.slice(0, 2200) : (job.caption || ''), publishNow: ab.publishNow === true, platforms: pickPlatforms(ab.platforms), scheduleAt: pickAt(ab.scheduleAt), tiktokDraft: ab.tiktokDraft === true });
        return send(res, 200, { ok: true, exporting: r === 'exportando' });
      }
      if (sub === 'envelope' && req.method === 'GET') {
        let buf;
        try { buf = await fsp.readFile(path.join(dir, 'audio16k.wav')); } catch { return send(res, 404, { error: 'No hay audio para este video' }); }
        const at = buf.indexOf('data');
        const pcm = buf.subarray(at + 8);
        const n = Math.floor(pcm.length / 4);
        const audio = new Float32Array(n);
        for (let i = 0; i < n; i++) audio[i] = pcm.readFloatLE(i * 4);
        const hopQ = Number(url.searchParams.get('hop'));
        const hop = Number.isFinite(hopQ) && hopQ >= 0.01 && hopQ <= 0.1 ? hopQ : 0.05;
        const db = frameDb(audio, 16000, hop);
        const values = Array.from(db, (d) => Math.round(Math.max(0, Math.min(1, (d + 60) / 54)) * 100) / 100);
        return send(res, 200, { hop, values });
      }
      if (sub === 'project' && req.method === 'GET') return streamFile(req, res, path.join(dir, 'project.json'), 'application/json', `${job.name || id}.project.json`);
      if (sub === 'input' && req.method === 'GET') return streamFile(req, res, path.join(dir, job.input), 'video/quicktime', `${job.name || id}.mov`);
      if (sub === 'rerender' && req.method === 'POST') {
        if (['en cola', 'analizando', 'transcribiendo', 'renderizando'].includes(job.status)) return send(res, 409, { error: 'Todavía se está procesando' });
        let project;
        try { project = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'Cuerpo no es JSON' }); }
        if (!Array.isArray(project.phrases) || !Array.isArray(project.cuts)) return send(res, 400, { error: 'project.json inválido' });
        if (url.searchParams.get('callbackUrl')) await updateJob(id, { callbackUrl: url.searchParams.get('callbackUrl') });
        await enqueue(id, 'rerender', project);
        return send(res, 202, { id, status: 'en cola' });
      }
    }
    send(res, 404, { error: 'Ruta no encontrada' });
  } catch (e) { console.error(e); if (!res.headersSent) send(res, 500, { error: e.message }); else res.end(); }
});

/** Recordatorio: entre 09:00 y 21:00 (hora de Chile), cada 1h, avisa si quedan videos aprobados sin publicar. */
async function checkPendingApprovals() {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Santiago', hour: 'numeric', hour12: false }).format(new Date()));
  if (hour < 9 || hour > 21) return;
  try {
    const count = await countPendingApprovals(listPhraseDrafts, countConversacionPendingApprovals);
    if (count > 0) {
      await notifyPhone({
        title: 'Videos esperando que los subas',
        body: `Tienes ${count} video${count === 1 ? '' : 's'} aprobado${count === 1 ? '' : 's'} sin publicar`,
        tags: 'bell',
      });
    }
  } catch (e) { console.error('chequeo de pendientes falló', e.message); }
}

await initDirs();
// Collage se eliminó del sistema: borra sus datos guardados (borradores e imágenes) si todavía existen.
for (const d of ['collage', 'collage-images']) {
  await fsp.rm(path.join(process.env.DATA_DIR || '/data', d), { recursive: true, force: true }).catch(() => {});
}
await initPhraseBroll();
await initConversacion();
await cleanup();
setInterval(() => cleanup().catch(() => {}), 6 * 3600 * 1000);
setInterval(() => checkPendingApprovals().catch(() => {}), 1 * 3600 * 1000);
server.listen(PORT, () => console.log(`bedit-engine escuchando en :${PORT}`));
server.headersTimeout = 0; server.requestTimeout = 0;    // subidas grandes
recover();
