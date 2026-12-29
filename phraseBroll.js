import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { run, probe } from './media.js';
import { registerFonts } from './fonts.js';
import { listMusic, musicByName, notifyPhone } from './jobs.js';
import { zernioEnabled, scheduleVideo } from './zernio.js';

const ROOT = path.join(process.env.DATA_DIR || '/data', 'phrase-broll');
const LIB = path.join(ROOT, 'library');
const CLIPS = path.join(LIB, 'clips');
const DRAFTS = path.join(ROOT, 'drafts');
const INDEX = path.join(LIB, 'index.json');
const STATE = path.join(ROOT, 'state.json');
const W = 1080, H = 1920, FPS = 30;
const MAX_PHRASE = 400;
/** Caja de texto manipulable con el mouse: centro (cx,cy) y ancho w en fracciones del cuadro, scale = tamaño de letra (1 = el de siempre), sy = estiramiento vertical. */
export function normalizeTextBox(b) {
  if (b === null || b === undefined) return null;
  const n = (v, lo, hi, d) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  return { cx: n(b.cx, 0.02, 0.98, 0.5), cy: n(b.cy, 0.02, 0.98, 0.5), w: n(b.w, 0.12, 1.2, 0.84), scale: n(b.scale, 0.3, 6, 1), sy: n(b.sy, 0.4, 3, 1) };
}
const active = new Map();
const renderQueue = [];
const queueLocks = new Map();
const baseBuilds = new Map();
let rendering = false;
let libraryMutation = Promise.resolve();
const clean = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const rand = (n) => crypto.randomInt(Math.max(1, n));
const shuffle = (items) => { const a = [...items]; for (let i = a.length - 1; i > 0; i--) { const j = rand(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// Estilos de texto para la frase (misma tipograf\u00eda Inter, var\u00eda el grosor y el color).
// Uno se elige al azar al crear cada video; se puede cambiar a mano desde el editor.
export const TEXT_STYLES = {
  'blanco-grueso': { label: 'Blanco grueso (cl\u00e1sico)', weight: 900, color: '#ffffff' },
  'blanco-fino': { label: 'Blanco fino', weight: 500, color: '#ffffff' },
  'naranjo-fino': { label: 'Naranjo fino', weight: 500, color: '#ffa94d' },
  'amarillo-fino': { label: 'Amarillo fino', weight: 500, color: '#ffe066' },
  'ambar-fino': { label: '\u00c1mbar fino', weight: 600, color: '#ffc94d' },
};
// Variedad aleatoria al crear: no incluye el cl\u00e1sico blanco grueso (ese queda como opci\u00f3n manual).
const RANDOM_TEXT_STYLES = ['blanco-fino', 'naranjo-fino', 'amarillo-fino', 'ambar-fino'];
function pickRandomTextStyle() { return RANDOM_TEXT_STYLES[rand(RANDOM_TEXT_STYLES.length)]; }
const draftDir = (id) => path.join(DRAFTS, id);
const safeId = (id) => /^[a-f0-9]{16}$/.test(id);

const ALIASES = [
  ['negocio', 'empresa', 'emprender', 'emprendimiento', 'ventas', 'vender', 'clientes', 'local', 'pyme', 'emprendedor'],
  ['trabajo', 'trabajar', 'oficina', 'computador', 'ordenador', 'pc', 'productividad', 'tarea', 'reunion', 'reunión'],
  ['estudio', 'estudiar', 'clases', 'universidad', 'colegio', 'aprendizaje', 'aprender', 'libro'],
  ['gym', 'gimnasio', 'entrenar', 'entrenamiento', 'ejercicio', 'pesas', 'fitness', 'deporte'],
  ['miedo', 'temor', 'ansiedad', 'inseguridad', 'nervios', 'duda', 'dudar'],
  ['viaje', 'viajar', 'avion', 'avión', 'aeropuerto', 'vacaciones', 'turismo', 'avioneta'],
  ['ia', 'inteligencia', 'artificial', 'claude', 'codex', 'programacion', 'programación', 'software', 'tecnologia', 'tecnología', 'aplicacion', 'aplicación'],
  ['redes', 'instagram', 'social', 'contenido', 'creador', 'creacion', 'creación', 'reel', 'reels', 'video'],
  ['descanso', 'dormir', 'sueño', 'sueno', 'cansancio', 'agotado', 'agotamiento'],
  ['auto', 'coche', 'vehiculo', 'vehículo', 'manejar', 'conducir', 'carro'],
  ['amigos', 'amistad', 'socializar', 'personas', 'gente', 'conversar', 'conversacion', 'conversación'],
];
const STOP = new Set('a al algo ante bajo con contra como de del desde donde durante e el ella ellas ellos en entre era es esa ese eso esta este esto fue ha hacia hasta la las le les lo los mas más me mi mis mucho muy ni no o para pero por que se sin sobre su sus te tu tus un una uno unas unos y ya'.split(' '));

async function readJson(file, fallback) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; } }
export async function phraseFileDigest(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
function serializeLibraryMutation(fn) {
  const task = libraryMutation.then(fn, fn);
  libraryMutation = task.catch(() => {});
  return task;
}
async function writeJson(file, value) {
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  await fs.writeFile(tmp, JSON.stringify(value, null, 2));
  await fs.rename(tmp, file);
}
async function libraryIndex() { const x = await readJson(INDEX, []); return Array.isArray(x) ? x : []; }
async function readState() { const x = await readJson(STATE, {}); return x && typeof x === 'object' ? x : {}; }
async function readDraftRaw(id) { return safeId(id) ? readJson(path.join(draftDir(id), 'draft.json'), null) : null; }
async function saveDraft(draft) { await writeJson(path.join(draftDir(draft.id), 'draft.json'), draft); }

export async function initPhraseBroll() {
  await Promise.all([fs.mkdir(CLIPS, { recursive: true }), fs.mkdir(DRAFTS, { recursive: true })]);
  if (!await fs.stat(INDEX).catch(() => null)) await writeJson(INDEX, []);
  const pending = [];
  for (const id of await fs.readdir(DRAFTS).catch(() => [])) {
    const draft = await readDraftRaw(id);
    if (draft && ['renderizando', 'en_cola'].includes(draft.status)) pending.push(draft);
  }
  pending.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  for (const draft of pending) startRender(draft);
}

export async function listPhraseClips() {
  return (await libraryIndex()).map(({ id, tags, duration, width, height, createdAt }) => ({ id, tags, duration, width, height, createdAt }));
}
export async function phraseClip(id) { return (await libraryIndex()).find((x) => x.id === id) || null; }
export async function phraseClipFile(id) {
  const item = await phraseClip(id);
  return item ? path.join(CLIPS, path.basename(item.file)) : null;
}
export async function addPhraseClip({ filename, tags, info, sourceHash }) {
  return serializeLibraryMutation(async () => {
    const labels = [...new Set((Array.isArray(tags) ? tags : []).map((x) => String(x).trim().slice(0, 40)).filter(Boolean))].slice(0, 16);
    if (!labels.length) throw new Error('Agrega al menos una etiqueta para que el sistema pueda relacionar el clip con una frase');
    const normalizedHash = await phraseFileDigest(filename);
    const entries = await libraryIndex();
    let upgradedIndex = false;
    for (const existing of entries) {
      let oldNormalizedHash = existing.normalizedHash;
      if (!oldNormalizedHash) {
        try { oldNormalizedHash = await phraseFileDigest(path.join(CLIPS, path.basename(existing.file))); }
        catch { continue; }
        existing.normalizedHash = oldNormalizedHash;
        upgradedIndex = true;
      }
      if ((sourceHash && existing.sourceHash === sourceHash) || oldNormalizedHash === normalizedHash) {
        if (upgradedIndex) await writeJson(INDEX, entries);
        throw new Error('Este video ya está en la biblioteca. No se agregó otra copia.');
      }
    }
    const id = crypto.randomBytes(8).toString('hex');
    const file = `${id}.mp4`;
    const finalPath = path.join(CLIPS, file);
    await fs.rename(filename, finalPath);
    const item = { id, file, tags: labels, duration: Math.round(info.duration * 1000) / 1000, width: info.width, height: info.height, sourceHash: sourceHash || null, normalizedHash, createdAt: new Date().toISOString() };
    entries.push(item);
    try { await writeJson(INDEX, entries); } catch (error) { await fs.rm(finalPath, { force: true }); throw error; }
    return { id: item.id, tags: item.tags, duration: item.duration, width: item.width, height: item.height, createdAt: item.createdAt };
  });
}
export async function updatePhraseClipTags(id, tags) {
  return serializeLibraryMutation(async () => {
    const entries = await libraryIndex();
    const item = entries.find((x) => x.id === id);
    if (!item) return null;
    const labels = [...new Set((Array.isArray(tags) ? tags : []).map((x) => String(x).trim().slice(0, 40)).filter(Boolean))].slice(0, 16);
    if (!labels.length) throw new Error('Cada clip necesita al menos una etiqueta');
    item.tags = labels;
    await writeJson(INDEX, entries);
    return { id, tags: labels };
  });
}
export async function updatePhraseClipTagsBatch(updates) {
  if (!Array.isArray(updates) || !updates.length) throw new Error('No hay etiquetas para guardar');
  return serializeLibraryMutation(async () => {
    const entries = await libraryIndex();
    const seen = new Set();
    const normalized = updates.map((update) => {
      const id = String(update?.id || '');
      if (!id || seen.has(id)) throw new Error('La selección de clips no es válida');
      seen.add(id);
      const item = entries.find((x) => x.id === id);
      if (!item) throw new Error('Uno de los clips ya no existe. Actualiza la biblioteca e inténtalo de nuevo.');
      const tags = [...new Set((Array.isArray(update.tags) ? update.tags : []).map((x) => String(x).trim().slice(0, 40)).filter(Boolean))].slice(0, 16);
      if (!tags.length) throw new Error('Cada clip necesita al menos una etiqueta');
      return { item, tags };
    });
    for (const { item, tags } of normalized) item.tags = tags;
    await writeJson(INDEX, entries);
    return { ok: true, count: normalized.length };
  });
}
export async function phraseClipIsUsed(id) {
  for (const draft of await listPhraseDrafts()) if ((draft.events || []).some((event) => event.clipId === id)) return true;
  return false;
}
export async function deletePhraseClip(id) {
  const entries = await libraryIndex();
  const item = entries.find((x) => x.id === id);
  if (!item) return false;
  if (await phraseClipIsUsed(id)) throw new Error('Este clip aparece en un borrador. Elimina o cambia ese borrador antes de borrar el clip.');
  await fs.rm(path.join(CLIPS, path.basename(item.file)), { force: true });
  await writeJson(INDEX, entries.filter((x) => x.id !== id));
  return true;
}

function phraseTerms(phrase) {
  const tokens = clean(phrase).replace(/[^\p{L}\p{N}]+/gu, ' ').split(/\s+/).filter((x) => x.length > 2 && !STOP.has(x));
  const expanded = new Set(tokens);
  for (const group of ALIASES) if (tokens.some((x) => group.includes(x))) group.forEach((x) => expanded.add(x));
  return expanded;
}
function scoreTags(phrase, tags) {
  const terms = phraseTerms(phrase);
  let score = 0;
  const matched = [];
  for (const raw of tags || []) {
    const tag = clean(raw).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (!tag) continue;
    const parts = tag.split(/\s+/);
    let hit = parts.some((part) => terms.has(part) || [...terms].some((t) => t.length > 4 && (t.startsWith(part) || part.startsWith(t))));
    if (!hit) {
      const tagAliases = ALIASES.find((group) => parts.some((part) => group.includes(part)));
      hit = !!tagAliases && tagAliases.some((term) => terms.has(term));
    }
    if (hit) { score += parts.length > 1 ? 2 : 1; matched.push(raw); }
  }
  return { score, matched };
}
function weightedPick(items) {
  const total = items.reduce((s, x) => s + Math.max(1, x.score || 1), 0);
  let n = Math.random() * total;
  for (const x of items) { n -= Math.max(1, x.score || 1); if (n <= 0) return x; }
  return items[items.length - 1];
}
function splitFrames(total, mins, maxs) {
  const out = [];
  function go(i, rem) {
    if (i === mins.length) return rem === 0;
    const min = Math.max(mins[i], rem - maxs.slice(i + 1).reduce((a, b) => a + b, 0));
    const max = Math.min(maxs[i], rem - mins.slice(i + 1).reduce((a, b) => a + b, 0));
    const choices = [];
    for (let f = Math.ceil(min / (FPS / 2)) * (FPS / 2); f <= max; f += FPS / 2) choices.push(f);
    if (!choices.length) return false;
    for (const f of shuffle(choices)) { out[i] = f; if (go(i + 1, rem - f)) return true; }
    return false;
  }
  return go(0, total) ? out : null;
}

async function chooseComposition(phrase) {
  const clips = await libraryIndex();
  if (!clips.length) throw new Error('Primero carga algunos videos en la biblioteca Frase + B-roll');
  const scored = clips.map((clip) => ({ clip, ...scoreTags(phrase, clip.tags) }));
  const relevant = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  // Ventana de "clips recientes" más amplia y exigencia de frescura más baja: preferimos
  // casi siempre dejar afuera lo ya usado, en vez de volver a los mismos clips tagueados.
  const recent = (await readState()).recentClipIds || [];
  let order = [...shuffle(relevant), ...shuffle(scored.filter((x) => !x.score))];
  const fresh = order.filter((x) => !recent.slice(-30).includes(x.clip.id));
  if (fresh.length >= Math.min(2, order.length)) order = fresh;
  if (!order.length) order = shuffle(scored);
  const unique = order.slice(0, Math.min(10, order.length));
  const warning = relevant.length < 4
    ? (relevant.length ? 'Había pocos clips con etiquetas relacionadas; completé la mezcla con otros clips disponibles. Revisa el contexto antes de aprobar.' : 'No encontré etiquetas relacionadas con la frase; usé clips disponibles al azar. Revisa el contexto antes de aprobar.')
    : '';

  if (unique.length === 1) throw new Error('Para crear un reel con tomas de 1 a 2,5 segundos necesito al menos 2 clips distintos en la biblioteca.');

  let count = unique.length >= 4 ? 4 + rand(3) : unique.length === 2 ? 6 : Math.min(6, unique.length * 2);
  count = Math.max(4, count);
  const choices = unique.map((x) => x.clip);
  let sequence = [];
  for (let i = 0; i < count; i++) {
    let candidates = choices.filter((c) => !sequence.length || sequence[sequence.length - 1].clip.id !== c.id);
    if (i < choices.length) candidates = candidates.filter((c) => !sequence.some((s) => s.clip.id === c.id));
    if (!candidates.length) candidates = choices.filter((c) => sequence.slice(-2).every((s) => s.clip.id !== c.id));
    if (!candidates.length) candidates = choices.filter((c) => sequence[sequence.length - 1]?.clip.id !== c.id);
    if (!candidates.length) candidates = choices;
    // El puntaje por etiquetas se achica (tope 2) para que no siempre gane el mismo clip muy tagueado.
    const picked = weightedPick(candidates.map((clip) => ({ clip, score: Math.min(2, scored.find((x) => x.clip.id === clip.id)?.score || 1) })));
    sequence.push({ clip: picked.clip, repeated: sequence.some((x) => x.clip.id === picked.clip.id) });
  }

  let allocation = null, targetFrames = null;
  for (const target of shuffle([8, 9, 10]).map((x) => x * FPS)) {
    const min = sequence.map(() => FPS), max = sequence.map((x) => Math.max(FPS, Math.min(x.repeated ? FPS : Math.floor(2.5 * FPS), Math.floor(x.clip.duration * FPS))));
    allocation = splitFrames(target, min, max);
    if (allocation) { targetFrames = target; break; }
  }
  if (!allocation) throw new Error('No pude distribuir las tomas entre 8 y 10 segundos. Prueba con más clips en la biblioteca.');
  const events = sequence.map((item, i) => {
    const maxStart = Math.max(0, item.clip.duration - allocation[i] / FPS);
    const sourceAt = maxStart > 0.15 ? Math.random() * maxStart : 0;
    return { clipId: item.clip.id, sourceAt: Math.round(sourceAt * FPS) / FPS, duration: allocation[i] / FPS };
  });
  return { duration: targetFrames / FPS, events, warning };
}

async function chooseMusic(exclude = []) {
  const tracks = await listMusic();
  if (!tracks.length) return null;
  const history = await readState();
  const recent = [...(history.recentMusic || []), ...exclude];
  const options = tracks.filter((x) => !recent.slice(-3).includes(x));
  const name = shuffle(options.length ? options : tracks)[0];
  return musicByName(name);
}
async function chooseFreshMix(phrase, avoidMusic = [], options = {}) {
  const state = await readState();
  const previous = new Set(state.recentCombos || []);
  let plan, music;
  if (options.music === false) return { plan: await chooseComposition(phrase), music: null };
  for (let attempt = 0; attempt < 8; attempt++) {
    plan = await chooseComposition(phrase);
    music = await chooseMusic(avoidMusic.concat(attempt ? [music?.name].filter(Boolean) : []));
    if (!music) break;
    const key = plan.events.map((x) => x.clipId).join(',') + '|' + music.name;
    if (!previous.has(key)) return { plan, music };
  }
  return { plan, music };
}
async function remember(draft) {
  const state = await readState();
  state.recentClipIds = [...(state.recentClipIds || []), ...(draft.events || []).map((x) => x.clipId)].slice(-150);
  const combo = (draft.events || []).map((x) => x.clipId).join(',') + '|' + (draft.musicName || '');
  state.recentCombos = [...(state.recentCombos || []), combo].slice(-30);
  if (draft.musicName) state.recentMusic = [...(state.recentMusic || []), draft.musicName].slice(-12);
  await writeJson(STATE, state);
}

function drawPhrase(phrase, outPath, textStyle = 'blanco-grueso', box = null) {
  registerFonts();
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  // Tipografía unificada con el resto del formato (Inter, en vez de Montserrat);
  // el grosor y el color varían según el estilo elegido (ver TEXT_STYLES arriba).
  const style = TEXT_STYLES[textStyle] || TEXT_STYLES['blanco-grueso'];
  const weight = style.weight;
  const outlined = false;
  const family = 'Inter';
  const manualLines = String(phrase || '').replace(/\r\n?/g, '\n').trim().split('\n');
  const tbx = normalizeTextBox(box);
  const wrapW = tbx ? W * tbx.w : W * 0.84;
  let px = tbx ? 46 * tbx.scale : 46;
  let lines = [];
  const wrap = (size) => {
      ctx.font = `${weight} ${size}px ${family}, sans-serif`;
    const result = [];
    for (const manualLine of manualLines) {
      const words = manualLine.trim().split(/[\t ]+/).filter(Boolean);
      if (!words.length) { result.push(''); continue; }
      let line = '';
      for (const word of words) {
        const next = line ? line + ' ' + word : word;
        if (line && ctx.measureText(next).width > wrapW) { result.push(line); line = word; }
        else line = next;
      }
      if (line) result.push(line);
    }
    return result;
  };
  lines = wrap(px);
  if (!tbx) while ((lines.some((line) => ctx.measureText(line).width > W * 0.88) || lines.length * px * 1.18 > H * 0.72) && px > 22) { px -= 2; lines = wrap(px); }
  const lineH = px * 1.18, y0 = tbx ? -((lines.length - 1) * lineH) / 2 : H / 2 - ((lines.length - 1) * lineH) / 2;
  ctx.save();
  if (tbx) { ctx.translate(W * tbx.cx, H * tbx.cy); ctx.scale(1, tbx.sy); }
  const X0 = tbx ? 0 : W / 2, maxW = tbx ? undefined : W * 0.88; ctx.font = `${weight} ${px}px ${family}, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = style.color;
  ctx.shadowColor = 'rgba(0,0,0,0.55)'; ctx.shadowBlur = px * 0.32; ctx.shadowOffsetX = 0; ctx.shadowOffsetY = px * 0.06;
  if (outlined) { ctx.strokeStyle = 'rgba(0,0,0,0.9)'; ctx.lineWidth = 4; ctx.lineJoin = 'round'; }
  lines.forEach((line, i) => {
    if (!line) return;
    if (outlined) ctx.strokeText(line, X0, y0 + i * lineH, maxW);
    ctx.fillText(line, X0, y0 + i * lineH, maxW);
  });
  ctx.restore();
  return fs.writeFile(outPath, canvas.toBuffer('image/png'));
}

async function renderPhraseBase(draft, outputFile) {
  const index = await libraryIndex();
  const filters = [];
  const inputs = [];
  for (let i = 0; i < draft.events.length; i++) {
    const event = draft.events[i];
    const clip = index.find((x) => x.id === event.clipId);
    if (!clip) throw new Error('Un clip de la mezcla ya no está en la biblioteca');
    const clipPath = path.join(CLIPS, path.basename(clip.file));
    inputs.push('-i', clipPath);
    const start = Math.max(0, Number(event.sourceAt) || 0).toFixed(3);
    const duration = Number(event.duration).toFixed(3);
    filters.push(`[${i}:v]trim=start=${start}:duration=${duration},setpts=PTS-STARTPTS,fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p[v${i}]`);
  }
  const duration = draft.events.reduce((sum, event) => sum + Number(event.duration), 0);
  filters.push(`${draft.events.map((_, i) => `[v${i}]`).join('')}concat=n=${draft.events.length}:v=1:a=0[base]`);
  const args = ['-y', '-v', 'error', '-nostats', '-filter_complex_threads', process.env.THREADS || '2', ...inputs, '-filter_complex', filters.join(';'), '-map', '[base]', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-threads', process.env.THREADS || '2', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-t', duration.toFixed(3), '-movflags', '+faststart', outputFile];
  await run('ffmpeg', args);
  const info = await probe(outputFile);
  if (Math.abs(info.duration - duration) > 0.12) throw new Error('El video base salió con una duración distinta a la mezcla');
  return info;
}

async function ensurePhraseBase(draft) {
  const baseFile = path.join(draftDir(draft.id), 'base.mp4');
  if (await fs.stat(baseFile).catch(() => null)) return baseFile;
  if (!baseBuilds.has(draft.id)) {
    const temp = path.join(draftDir(draft.id), `base.next-${crypto.randomBytes(4).toString('hex')}.mp4`);
    const building = (async () => {
      try { await renderPhraseBase(draft, temp); await fs.rename(temp, baseFile); }
      finally { await fs.rm(temp, { force: true }); }
    })().finally(() => baseBuilds.delete(draft.id));
    baseBuilds.set(draft.id, building);
  }
  await baseBuilds.get(draft.id);
  return baseFile;
}

async function composePhraseOutput({ draft, baseFile, outputFile, phrase = draft.phrase, textStyle = draft.textStyle || 'blanco-grueso', musicName = draft.musicName, textBox = draft.textBox }) {
  const selectedMusic = String(musicName || '');
  const music = selectedMusic ? await musicByName(selectedMusic) : null;
  if (selectedMusic && !music) throw new Error('No pude acceder a la canción elegida; elige otra pista');
  const duration = Number(draft.duration) || draft.events.reduce((sum, event) => sum + Number(event.duration), 0);
  const overlayPath = path.join(draftDir(draft.id), 'phrase-overlay.png');
  await drawPhrase(phrase, overlayPath, textStyle, textBox);
  const fade = Math.min(0.8, Math.max(0.15, duration / 12));
  const graph = [
    '[1:v]format=rgba[text]',
    '[0:v][text]overlay=0:0:format=auto:shortest=1,format=yuv420p[vout]',
    ...(music ? [`[2:a]aresample=48000,aformat=channel_layouts=stereo,atrim=duration=${duration.toFixed(3)},asetpts=PTS-STARTPTS,loudnorm=I=-17:TP=-1.5:LRA=11,afade=t=out:st=${Math.max(0, duration - fade).toFixed(3)}:d=${fade.toFixed(3)},alimiter=limit=0.95:level=disabled[aout]`] : []),
  ].join(';');
  await fs.rm(outputFile, { force: true });
  const args = ['-y', '-v', 'error', '-nostats', '-filter_complex_threads', process.env.THREADS || '2', '-i', baseFile, '-loop', '1', '-framerate', String(FPS), '-i', overlayPath];
  if (music) args.push('-stream_loop', '-1', '-i', music.path);
  args.push('-filter_complex', graph, '-map', '[vout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-threads', process.env.THREADS || '2', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-t', duration.toFixed(3), '-movflags', '+faststart');
  if (music) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  else args.push('-an');
  args.push(outputFile);
  await run('ffmpeg', args);
  const info = await probe(outputFile);
  if (Math.abs(info.duration - duration) > 0.12) throw new Error('El MP4 salió con una duración distinta a la mezcla');
  return info;
}

async function renderDraftFile(draft) {
  const dir = draftDir(draft.id);
  const baseTmp = path.join(dir, `base.next-${crypto.randomBytes(4).toString('hex')}.mp4`);
  const finalTmp = path.join(dir, `final.next-${crypto.randomBytes(4).toString('hex')}.mp4`);
  try {
    await renderPhraseBase(draft, baseTmp);
    await fs.rename(baseTmp, path.join(dir, 'base.mp4'));
    const info = await composePhraseOutput({ draft, baseFile: path.join(dir, 'base.mp4'), outputFile: finalTmp });
    await fs.rename(finalTmp, path.join(dir, 'final.mp4'));
    draft.typographyVersion = 3;
    return { duration: info.duration, width: info.width, height: info.height, fileSize: (await fs.stat(path.join(dir, 'final.mp4'))).size };
  } finally {
    await Promise.all([fs.rm(baseTmp, { force: true }), fs.rm(finalTmp, { force: true })]);
  }
}

function startRender(draft) {
  if (active.has(draft.id)) return;
  const queued = rendering || renderQueue.length > 0;
  draft.status = queued ? 'en_cola' : 'renderizando';
  draft.progress = queued ? 0 : 0.03;
  active.set(draft.id, true);
  renderQueue.push(draft);
  void saveDraft(draft).then(() => pumpPhraseRenders()).catch((error) => {
    active.delete(draft.id);
    const index = renderQueue.findIndex((item) => item.id === draft.id);
    if (index >= 0) renderQueue.splice(index, 1);
    console.error('No se pudo guardar el trabajo en cola', error);
  });
}
function withQueueLock(id, fn) {
  if (queueLocks.has(id)) throw new Error('Ese video ya se está actualizando. Espera un momento.');
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  queueLocks.set(id, { wait });
  return Promise.resolve().then(fn).finally(() => {
    if (queueLocks.get(id)?.wait === wait) queueLocks.delete(id);
    release();
  });
}
async function pumpPhraseRenders() {
  if (rendering) return;
  rendering = true;
  while (renderQueue.length) {
    const draft = renderQueue[0];
    const lock = queueLocks.get(draft.id);
    if (lock) { await lock.wait; continue; }
    renderQueue.shift();
    try {
      draft.status = 'renderizando'; draft.progress = 0.03; draft.updatedAt = new Date().toISOString(); await saveDraft(draft);
      const stats = await renderDraftFile(draft);
      const latest = await readDraftRaw(draft.id);
      if (latest) { latest.status = 'listo'; latest.progress = 1; latest.error = null; latest.stats = stats; latest.typographyVersion = 3; await saveDraft(latest); await remember(latest); }
    } catch (error) {
      const latest = await readDraftRaw(draft.id);
      if (latest) {
        latest.status = 'error'; latest.progress = 0;
        latest.error = String(error.message || error).slice(0, 1200);
        await saveDraft(latest);
      }
    } finally { active.delete(draft.id); }
  }
  rendering = false;
}

export async function createPhraseDraft(phrase, musicMode = 'random') {
  const text = String(phrase || '').trim();
  if (!text || text.length > MAX_PHRASE) throw new Error('Escribe una frase de hasta ' + MAX_PHRASE + ' caracteres');
  const silent = musicMode === 'none';
  const tracks = silent ? [] : await listMusic();
  if (!silent && !tracks.length) throw new Error('No hay canciones en la biblioteca de B‑Edit; agrega música antes de crear un video');
  const { plan, music } = await chooseFreshMix(text, [], { music: !silent });
  if (!silent && !music) throw new Error('No pude seleccionar música de la biblioteca de B‑Edit');
  const id = crypto.randomBytes(8).toString('hex');
  const draft = { id, phrase: text, fontStyle: 'montserrat-heavy', textStyle: pickRandomTextStyle(), typographyVersion: 3, status: 'renderizando', progress: 0.03, approved: false, published: false, deleted: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), duration: plan.duration, events: plan.events, musicName: music?.name || '', warning: plan.warning, error: null };
  await fs.mkdir(draftDir(id), { recursive: true }); await saveDraft(draft); startRender(draft);
  return draft;
}
export async function listPhraseDrafts() {
  const out = [];
  for (const id of await fs.readdir(DRAFTS).catch(() => [])) {
    const d = await readDraftRaw(id);
    if (d && !d.deleted) out.push({ id: d.id, phrase: d.phrase, fontStyle: d.fontStyle || 'montserrat', textStyle: d.textStyle || 'blanco-grueso', textBox: d.textBox || null, zernio: d.zernio || null, caption: d.caption || '', typographyVersion: d.typographyVersion || 0, status: d.status, progress: d.progress, approved: !!d.approved, published: !!d.published, createdAt: d.createdAt, updatedAt: d.updatedAt, duration: d.duration, warning: d.warning, error: d.error, musicName: d.musicName, events: d.events });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export async function getPhraseDraft(id) {
  const draft = await readDraftRaw(id);
  if (!draft || draft.deleted) return null;
  return draft;
}
export async function phraseDraftBaseFile(id) {
  const draft = await readDraftRaw(id);
  if (!draft || draft.deleted || draft.status !== 'listo') return null;
  return ensurePhraseBase(draft);
}
export async function applyPhraseDraftMusic(id, musicName) {
  if (active.has(id)) throw new Error('Espera a que termine la operación actual antes de cambiar la música');
  const draft = await readDraftRaw(id);
  if (!draft || draft.deleted || draft.status !== 'listo') throw new Error('El video debe estar listo para cambiar la música');
  const trackName = String(musicName || '');
  const track = trackName ? await musicByName(trackName) : null;
  if (trackName && !track) throw new Error('Esa canción no está disponible');
  if ((track?.name || '') === (draft.musicName || '')) return draft;
  if (active.has(id)) throw new Error('El video está ocupado en otra operación');
  active.set(id, true);
  const dir = draftDir(id), finalFile = path.join(dir, 'final.mp4');
  const tempFile = path.join(dir, `final.music-${crypto.randomBytes(4).toString('hex')}.mp4`);
  try {
    const duration = Number(draft.duration) || (await probe(finalFile)).duration;
    if (track) {
      const fade = Math.min(0.8, Math.max(0.15, duration / 12));
      const graph = `[1:a]aresample=48000,aformat=channel_layouts=stereo,atrim=duration=${duration.toFixed(3)},asetpts=PTS-STARTPTS,loudnorm=I=-17:TP=-1.5:LRA=11,afade=t=out:st=${Math.max(0, duration - fade).toFixed(3)}:d=${fade.toFixed(3)},alimiter=limit=0.95:level=disabled[aout]`;
      await run('ffmpeg', ['-y', '-v', 'error', '-nostats', '-i', finalFile, '-stream_loop', '-1', '-i', track.path, '-filter_complex', graph, '-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', duration.toFixed(3), '-movflags', '+faststart', tempFile]);
    } else {
      await run('ffmpeg', ['-y', '-v', 'error', '-nostats', '-i', finalFile, '-map', '0:v:0', '-c:v', 'copy', '-an', '-t', duration.toFixed(3), '-movflags', '+faststart', tempFile]);
    }
    const info = await probe(tempFile);
    if (Math.abs(info.duration - duration) > 0.12) throw new Error('El MP4 salió con una duración distinta');
    await fs.rename(tempFile, finalFile);
    draft.musicName = track?.name || ''; draft.approved = false; draft.published = false; draft.updatedAt = new Date().toISOString();
    await saveDraft(draft);
    return draft;
  } finally {
    await fs.rm(tempFile, { force: true });
    active.delete(id);
  }
}
export async function applyPhraseDraftTypography(id, input) {
  if (active.has(id)) throw new Error('Espera a que termine la operación actual antes de cambiar el texto');
  const draft = await readDraftRaw(id);
  if (!draft || draft.deleted || draft.status !== 'listo') throw new Error('El video debe estar listo para cambiar el texto');
  const phrase = String(input.phrase ?? draft.phrase).trim();
  if (!phrase || phrase.length > MAX_PHRASE) throw new Error('La frase debe tener entre 1 y ' + MAX_PHRASE + ' caracteres');
  const fontStyle = 'montserrat-heavy';
  const textStyle = String(input.textStyle ?? draft.textStyle ?? 'blanco-grueso');
  if (!TEXT_STYLES[textStyle]) throw new Error('Ese estilo de texto no existe');
  const musicName = String(input.musicName ?? draft.musicName ?? '');
  if (musicName && !await musicByName(musicName)) throw new Error('Esa canción no está disponible');
  if (active.has(id)) throw new Error('El video está ocupado en otra operación');
  const textBox = input.textBox === undefined ? (draft.textBox || null) : normalizeTextBox(input.textBox);
  const sameBox = JSON.stringify(textBox) === JSON.stringify(draft.textBox || null);
  if (textStyle === (draft.textStyle || 'blanco-grueso') && phrase === draft.phrase && musicName === draft.musicName && sameBox && draft.typographyVersion === 3) return draft;
  active.set(id, true);
  const dir = draftDir(id), finalFile = path.join(dir, 'final.mp4');
  const tempFile = path.join(dir, `final.text-${crypto.randomBytes(4).toString('hex')}.mp4`);
  try {
    const baseFile = await ensurePhraseBase(draft);
    await composePhraseOutput({ draft, baseFile, outputFile: tempFile, phrase, textStyle, musicName, textBox });
    await fs.rename(tempFile, finalFile);
    draft.textBox = textBox;
    draft.phrase = phrase; draft.fontStyle = fontStyle; draft.textStyle = textStyle; draft.musicName = musicName; draft.typographyVersion = 3;
    if (input.preserveState !== true) { draft.approved = false; draft.published = false; }
    draft.updatedAt = new Date().toISOString();
    await saveDraft(draft);
    return draft;
  } finally {
    await fs.rm(tempFile, { force: true });
    active.delete(id);
  }
}
export async function editQueuedPhrase(id, phrase) {
  const queued = renderQueue.find((item) => item.id === id && item.status === 'en_cola');
  if (!queued || !active.has(id)) throw new Error('Este video ya empezó a renderizarse o ya no está en la cola.');
  const text = String(phrase || '').trim();
  if (!text || text.length > MAX_PHRASE) throw new Error('La frase debe tener entre 1 y ' + MAX_PHRASE + ' caracteres');
  return withQueueLock(id, async () => {
    if (!renderQueue.includes(queued) || queued.status !== 'en_cola') throw new Error('Este video ya empezó a renderizarse o ya no está en la cola.');
    const { plan, music } = await chooseFreshMix(text, [queued.musicName], { music: !!queued.musicName });
    if (queued.musicName && !music) throw new Error('No hay música disponible en B‑Edit');
    const draft = await readDraftRaw(id);
    if (!draft || draft.deleted || draft.status !== 'en_cola') throw new Error('Este video ya no está en la cola.');
    draft.phrase = text; draft.events = plan.events; draft.duration = plan.duration;
    draft.musicName = music?.name || ''; draft.fontStyle = 'montserrat-heavy'; draft.textStyle = draft.textStyle || pickRandomTextStyle(); draft.typographyVersion = 3; draft.warning = plan.warning; draft.progress = 0;
    draft.updatedAt = new Date().toISOString();
    await saveDraft(draft);
    Object.assign(queued, draft);
    return draft;
  });
}
export async function editPhraseDraft(id, input) {
  const draft = await readDraftRaw(id);
  if (!draft || draft.deleted) return null;
  if (active.has(id)) throw new Error('El video todavía se está renderizando');
  const phrase = String(input.phrase ?? draft.phrase).trim();
  if (!phrase || phrase.length > MAX_PHRASE) throw new Error('La frase debe tener entre 1 y ' + MAX_PHRASE + ' caracteres');
  const fontStyle = 'montserrat-heavy';
  if (!Array.isArray(input.events) || input.events.length < 1 || input.events.length > 8) throw new Error('La mezcla debe tener entre 1 y 8 tomas');
  const index = await libraryIndex();
  const events = input.events.map((event) => {
    const clip = index.find((x) => x.id === event.clipId);
    const dur = Number(event.duration);
    if (!clip || !Number.isFinite(dur) || dur < 1 || dur > 2.5 || dur > clip.duration) throw new Error('Cada toma debe durar entre 1 y 2,5 segundos y no puede superar la duración de su clip');
    const src = Math.max(0, Math.min(Number(event.sourceAt) || 0, Math.max(0, clip.duration - dur)));
    return { clipId: clip.id, sourceAt: src, duration: Math.round(dur * FPS) / FPS };
  });
  for (let i = 0; i < events.length; i++) for (let j = 0; j < i; j++) {
    if (events[i].clipId === events[j].clipId) {
      if (i - j < 2) throw new Error('Si repites un clip, deja al menos otra toma distinta entre medio');
      if (events[i].duration > 1 || events[j].duration > 1) throw new Error('Las apariciones repetidas deben durar máximo 1 segundo');
    }
  }
  const duration = events.reduce((sum, e) => sum + e.duration, 0);
  if (duration < 8 || duration > 10) throw new Error('La duración final debe quedar entre 8 y 10 segundos');
  let musicName = input.musicName === undefined ? draft.musicName : String(input.musicName || '');
  if (musicName && !await musicByName(musicName)) throw new Error('Elige una canción disponible');
  draft.phrase = phrase; draft.fontStyle = fontStyle; draft.textStyle = draft.textStyle || pickRandomTextStyle(); draft.typographyVersion = 3; draft.events = events; draft.duration = duration; draft.musicName = musicName;
  draft.status = 'renderizando'; draft.progress = 0.03; draft.error = null; draft.approved = false; draft.published = false; draft.updatedAt = new Date().toISOString();
  await saveDraft(draft); startRender(draft);
  return draft;
}
export async function regeneratePhraseDraft(id) {
  const draft = await readDraftRaw(id);
  if (!draft || draft.deleted) return null;
  if (active.has(id)) throw new Error('El video todavía se está renderizando');
  const { plan, music } = await chooseFreshMix(draft.phrase, [draft.musicName], { music: !!draft.musicName });
  if (draft.musicName && !music) throw new Error('No hay música disponible en B‑Edit');
  draft.events = plan.events; draft.duration = plan.duration; draft.musicName = music?.name || ''; draft.fontStyle = 'montserrat-heavy'; draft.textStyle = draft.textStyle || pickRandomTextStyle(); draft.typographyVersion = 3; draft.warning = plan.warning;
  draft.status = 'renderizando'; draft.progress = 0.03; draft.error = null; draft.approved = false; draft.published = false; draft.updatedAt = new Date().toISOString();
  await saveDraft(draft); startRender(draft);
  return draft;
}
export async function setPhraseDraftState(id, state) {
  const draft = await readDraftRaw(id);
  if (!draft || draft.deleted) return null;
  if (!['pendiente', 'aprobado', 'publicado'].includes(state)) throw new Error('Estado no válido');
  if (state !== 'pendiente' && draft.status !== 'listo') throw new Error('El render todavía no está listo');
  draft.approved = state === 'aprobado' || state === 'publicado'; draft.published = state === 'publicado'; draft.updatedAt = new Date().toISOString();
  await saveDraft(draft); return draft;
}
export async function removePhraseDraft(id) {
  const queued = renderQueue.find((item) => item.id === id && item.status === 'en_cola');
  if (queued && active.has(id)) {
    return withQueueLock(id, async () => {
      if (!renderQueue.includes(queued) || queued.status !== 'en_cola') throw new Error('Este video ya empezó a renderizarse; no se puede quitar de la cola.');
      const draft = await readDraftRaw(id);
      if (!draft || draft.deleted) return false;
      await fs.rm(draftDir(id), { recursive: true, force: true });
      renderQueue.splice(renderQueue.indexOf(queued), 1);
      active.delete(id);
      return true;
    });
  }
  const draft = await readDraftRaw(id);
  if (!draft) return false;
  if (active.has(id)) throw new Error('Espera a que termine el render antes de eliminar este borrador');
  await fs.rm(draftDir(id), { recursive: true, force: true });
  return true;
}
export async function phraseDraftFile(id) {
  const draft = await readDraftRaw(id);
  if (!draft || draft.status !== 'listo') return null;
  const file = path.join(draftDir(id), 'final.mp4');
  return await fs.stat(file).catch(() => null) ? file : null;
}


/** Publica o programa el video final del borrador en Zernio (Instagram + TikTok), igual que la edición automática. */
export async function publishPhraseDraft(id, opts = {}) {
  if (!zernioEnabled()) throw new Error('Zernio no está configurado en el servidor');
  const draft = await readDraftRaw(id);
  if (!draft || draft.deleted) throw new Error('No existe ese borrador');
  if (draft.status !== 'listo') throw new Error('El render todavía no está listo');
  if (active.has(id)) throw new Error('Espera a que termine la operación actual');
  if (draft.zernio?.status === 'programando') throw new Error('Ya se está programando');
  if (draft.zernio?.postId && opts.force !== true) throw new Error('Este video ya está programado en redes');
  const file = path.join(draftDir(id), 'final.mp4');
  if (!await fs.stat(file).catch(() => null)) throw new Error('Falta el MP4 final; renderiza el borrador');
  const platforms = Array.isArray(opts.platforms) && opts.platforms.length ? opts.platforms : null;
  const onlyTikTok = platforms && platforms.every((x) => x === 'tiktok');
  let caption = String(opts.caption || '').trim().slice(0, 2200);
  if (!caption && !onlyTikTok) caption = String(draft.phrase || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  draft.caption = caption; draft.zernio = { status: 'programando' }; draft.updatedAt = new Date().toISOString();
  await saveDraft(draft);
  (async () => {
    try {
      const r = await scheduleVideo({ file, caption, publishNow: opts.publishNow === true, only: platforms, at: opts.scheduleAt || null, draft: opts.tiktokDraft === true });
      const d = await readDraftRaw(id);
      if (d) { d.zernio = { status: 'programado', ...r }; d.approved = true; d.published = true; d.updatedAt = new Date().toISOString(); await saveDraft(d); }
      const hora = new Date(r.scheduledFor).toLocaleString('es-CL', { timeZone: process.env.ZERNIO_TZ || 'America/Santiago', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      await notifyPhone({ title: 'Programado (Frase + B-roll)', body: hora + ' · ' + r.platforms.join(' + '), tags: 'calendar' });
    } catch (e) {
      const d = await readDraftRaw(id).catch(() => null);
      if (d) { d.zernio = { status: 'error', error: String(e.message).slice(0, 300) }; await saveDraft(d); }
      await notifyPhone({ title: 'No se pudo programar (Frase + B-roll)', body: String(e.message).slice(0, 200), tags: 'warning' }).catch(() => {});
    }
  })();
  return draft;
}
