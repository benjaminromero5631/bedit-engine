// Plan de edición (puro, sin I/O): frases, zooms y apoyos. Port fiel de la extensión.
import { PRESET } from './config.js';
import { stripPunct, plainText } from './draw.js';
import { keepFromCuts, srcToOut, outToSrc, detectCuts, mergeCutRanges, CUT_PRESETS } from './cuts.js';

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** chunks: [{text, timestamp:[a,b]}] (una palabra por chunk). Devuelve {phrases, words, fillers}.
 * `stripFillers` = false deja las muletillas como palabras normales (no se cortan ni se sacan
 * del subtítulo); lo usa el formato Conversación, donde cortar una muletilla podría comerse
 * el inicio de lo que dice la otra persona. Por defecto se comporta igual que siempre. */

// Nombres propios y siglas que Whisper suele escribir mal (formato con gancho).
const PROPER = { claude: 'Claude', duet: 'Duet', code: 'Code', tdah: 'TDAH', apis: 'APIs', api: 'API', ia: 'IA', youtube: 'YouTube', instagram: 'Instagram', tiktok: 'TikTok', whatsapp: 'WhatsApp', chatgpt: 'ChatGPT', n8n: 'n8n' };
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** Subtítulo de una palabra: mayúscula al inicio de cada frase, sin puntos ni comas, ¿? en preguntas, nombres bien escritos. */
function applyOneWordSpelling(words) {
  let start = true;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let t = w.clean.toLowerCase();
    const prev = (words[i - 1]?.clean || '').toLowerCase();
    if (PROPER[t] && (t !== 'code' && t !== 'duet' || prev === 'claude')) t = PROPER[t];
    if (start) t = cap(t);
    let pre = '', post = '';
    if (start) {   // ¿ al inicio si la frase termina con ?
      for (let j = i; j < words.length; j++) {
        if (/[?]$/.test(words[j].raw)) { pre = '¿'; break; }
        if (/[.!…]$/.test(words[j].raw)) break;
      }
    }
    if (/[?]$/.test(w.raw)) post = '?';
    w.shown = pre + t + post;
    start = /[.?!…]$/.test(w.raw);
  }
}

export function buildPhrases(chunks, { stripFillers = true, maxWords = null } = {}) {
  const S = maxWords ? { ...PRESET.subtitle, maxWords } : PRESET.subtitle;
  const words = [];
  const fillers = [];
  for (const c of chunks) {
    const raw = (c.text || '').trim();
    if (!raw) continue;
    const clean = stripPunct(raw);
    if (!clean) continue;
    const a = c.timestamp?.[0] ?? 0;
    const b = c.timestamp?.[1] ?? a + 0.3;
    // palabra corta (de, y, que…) alargada más de 0,8 s = muletilla estirada: se corta
    if (stripFillers && b - a > 0.8 && clean.length <= 3) { fillers.push({ start: a, end: b }); continue; }
    if (stripFillers && PRESET.fillerRegex.test(clean)) { fillers.push({ start: a, end: Math.max(b, a + 0.05) }); continue; }
    const confidence = Number.isFinite(c.confidence) ? c.confidence : null;
    words.push({ raw, clean, start: a, end: Math.max(b, a + 0.05), confidence });
  }
  if (maxWords === 1) applyOneWordSpelling(words);
  const phrases = [];
  let cur = [];
  const flush = () => {
    if (!cur.length) return;
    let text = cur.map((w) => w.clean).join(' ');
    if (maxWords === 1) text = cur[0].shown;
    else if (PRESET.lowercase) text = text.toLowerCase();
    phrases.push({ start: cur[0].start, end: cur[cur.length - 1].end, text, kind: 'base', keepBase: false, ...(maxWords === 1 ? { style: 'palabra' } : {}) });
    cur = [];
  };
  for (const w of words) {
    if (cur.length && w.start - cur[cur.length - 1].end > S.pauseBreakSec) flush();
    cur.push(w);
    const endsSentence = /[.?!…]$/.test(w.raw);
    const endsClause = /[,;:]$/.test(w.raw);
    if (cur.length >= S.maxWords || endsSentence || (endsClause && cur.length >= 3)) flush();
  }
  flush();
  for (let i = 0; i < phrases.length; i++) {
    const nxt = phrases[i + 1];
    if (maxWords === 1) { phrases[i].end = nxt ? nxt.start : phrases[i].end + 0.2; continue; }   // cada palabra se queda hasta que empieza la siguiente
    if (nxt) phrases[i].end = nxt.start - phrases[i].end < 0.35 ? nxt.start : Math.min(phrases[i].end + 0.2, nxt.start);
    else phrases[i].end += 0.2;
  }
  return { phrases, words: words.map((w) => ({ start: w.start, end: w.end, text: w.clean, raw: w.raw, confidence: w.confidence })), fillers };
}

const STOP = new Set('el la los las un una unos unas de del al a en y o u e que se su sus mi mis tu tus me te lo le les con por para como más mas pero si sí no ya es son fue era ser está esta están este esto eso esa ese muy hay he ha han yo tú vas voy va ahí ahi'.split(' '));
export function keyWords(text) {
  const w = plainText(text).split(' ').filter(Boolean);
  if (w.length <= 3) return w.join(' ');
  const score = (x) => (STOP.has(x.toLowerCase()) ? 0 : Math.min(x.length, 9));
  let best = 0, bi = 0;
  for (let i = 0; i + 3 <= w.length; i++) {
    const sc = score(w[i]) + score(w[i + 1]) + score(w[i + 2]);
    if (sc >= best) { best = sc; bi = i; }
  }
  const win = w.slice(bi, bi + 3);
  while (win.length > 2 && STOP.has(win[0].toLowerCase())) win.shift();
  while (win.length > 2 && STOP.has(win[win.length - 1].toLowerCase())) win.pop();
  return win.join(' ');
}

export function generateZooms({ phrases, keep, outDuration, seed = 1 }) {
  const Z = PRESET.zoom;
  if (!Z.enabled || !outDuration) return [];
  const rng = mulberry32(seed);
  const starts = phrases.map((p) => srcToOut(keep, p.start));
  const ev = [];
  let cur = 1, lastEnd = 0, lastStart = -Infinity;
  const total = outDuration;
  let t = 2.5 + rng();
  while (t < total - 1.2) {
    const lower = Number.isFinite(lastStart) ? lastStart + Z.everySecMin : 1.5;
    const upper = Number.isFinite(lastStart) ? lastStart + Z.everySecMax : Math.max(lower, 4.5);
    let s = Math.max(lower, Math.min(upper, t)), bestD = Infinity;
    for (const ps of starts) {
      const d = Math.abs(ps - t);
      if (ps >= lower && ps <= upper && d < bestD && d <= Z.snapWindowSec) { bestD = d; s = ps; }
    }
    s = Math.max(s, lastEnd + 0.2, lower);
    if (s > total - 1.0) break;
    const fast = rng() < 0.5;
    const dur = fast ? Z.fastSec : Z.slowSec;
    const to = cur === 1 ? Z.scaleMin + rng() * (Z.scaleMax - Z.scaleMin) : 1;
    ev.push({ t0: s, t1: s + dur, from: cur, to, ease: fast ? 'out' : 'inout' });
    cur = to; lastEnd = s + dur; lastStart = s;
    t = s + Z.everySecMin + rng() * (Z.everySecMax - Z.everySecMin);
  }
  if (cur !== 1 && total - lastEnd > 1.2) {
    const s = Math.min(lastEnd + 0.6, total - 1.0);
    ev.push({ t0: s, t1: s + Z.slowSec, from: cur, to: 1, ease: 'inout' });
  }
  return ev;
}

/** Genera ráfagas de "tarjetas de palabra" a pantalla completa (3–6 palabras consecutivas,
 * con el tiempo real en que se dijeron) para el formato Talking head. 100% automático y
 * determinístico por seed: no depende de que se marque nada a mano. */
export function generateWordCards({ words = [], keep, outDuration, seed = 1 }) {
  const C = PRESET.wordCard;
  if (!C || !C.enabled || !outDuration || !keep || !keep.length) return [];
  const rng = mulberry32((seed || 1) + 9173);
  const live = [];
  for (const w of words) {
    if (w.x) continue;
    const s = srcToOut(keep, w.start);
    const e = srcToOut(keep, w.end);
    const text = stripPunct(w.text || w.raw || '');
    // Si una palabra cae justo al borde de un corte, su tiempo de inicio/fin en la fuente
    // puede mapear a un hueco grande en la salida (como si el corte "atravesara" la palabra).
    // Si pasa eso, mejor no usarla como ancla de una ráfaga: se vería pegada en pantalla
    // mucho más de lo real mientras el audio real ya avanzó varias palabras más.
    if (!(e > s) || !text || e - s > C.maxWordDur * 1.3) continue;
    live.push({ s, e, text });
  }
  if (live.length < 2) return [];
  const events = [];
  let cursor = C.startAfterSec + rng() * C.everySecMin;
  let wi = 0;
  while (cursor < outDuration - C.endBeforeSec) {
    while (wi < live.length && live[wi].s < cursor) wi++;
    if (wi >= live.length) break;
    const burstLen = Math.min(live.length - wi, C.burstMin + Math.floor(rng() * (C.burstMax - C.burstMin + 1)));
    if (burstLen < 2) break;
    let tEnd = cursor;
    const burst = [];
    for (let k = 0; k < burstLen; k++) {
      const w = live[wi + k];
      const s = Math.max(w.s, tEnd);
      const dur = Math.min(C.maxWordDur, Math.max(C.minWordDur, w.e - w.s));
      const e = s + dur;
      if (e > outDuration - C.endBeforeSec) break;
      burst.push({ t0: s, t1: e, text: w.text });
      tEnd = e;
    }
    if (burst.length >= 2) events.push(...burst);
    wi += burstLen;
    cursor = tEnd + C.everySecMin + rng() * (C.everySecMax - C.everySecMin);
  }
  return events;
}

/** Devuelve phrases con los apoyos automáticos (auto:true) ya sincronizados con los zooms. */
export function withAutoSupport(phrases, zoomEvents, keep) {
  const S = PRESET.autoSupport;
  const out = phrases.filter((p) => !p.auto);
  if (S && S.enabled && zoomEvents.length && keep) {
    const used = new Set(); const added = [];
    zoomEvents.forEach((ev) => {
      const tSrc = outToSrc(keep, ev.t0 + 0.05);
      const base = out.find((p) => p.kind === 'base' && tSrc >= p.start && tSrc < p.end);
      if (!base || used.has(base)) return;
      if (out.some((p) => p.kind === 'dest' && tSrc >= p.start && tSrc < p.end)) return;
      if (out.some((p) => p.kind === 'apoyo' && p.start < base.end && p.end > base.start)) return;
      const text = keyWords(base.text);
      if (!text) return;
      used.add(base);
      added.push({ start: base.start, end: base.end, text, kind: 'apoyo', auto: true, keepBase: false,
        pos: { x: S.xAlt[added.length % S.xAlt.length], y: PRESET.support.centerYPct } });
    });
    out.push(...added);
  }
  out.sort((a, b) => a.start - b.start || (a.kind === 'apoyo') - (b.kind === 'apoyo'));
  return out;
}

/** Zoom en el instante de salida T (s). */
export function zoomAtOut(events, T) {
  let z = 1;
  for (const e of events) {
    if (T < e.t0) break;
    if (T >= e.t1) { z = e.to; continue; }
    const p = (T - e.t0) / (e.t1 - e.t0);
    const k = e.ease === 'out' ? 1 - Math.pow(1 - p, 3) : 0.5 - 0.5 * Math.cos(Math.PI * p);
    return e.from + (e.to - e.from) * k;
  }
  return z;
}

const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zñ0-9]/g, '');

/** Tomas repetidas: "hola como es… hola como e… hola como estas" → quita los intentos incompletos y deja el último. */
export function detectRepeats(words, { maxLen = 10, maxGap = 2.0 } = {}) {
  const n = words.length;
  const nw = words.map((w) => norm(w.text || w.raw));
  const out = new Set();
  const close = (a, b) => a && b && (a === b || a.startsWith(b) || b.startsWith(a));
  let i = 0;
  while (i < n - 1) {
    let hit = -1;
    for (let j = i + 1; j <= Math.min(n - 1, i + maxLen); j++) {
      if (words[j].start - words[j - 1].end > maxGap) break;
      const L = j - i;
      if (L === 1) {
        // palabra cortada a medias y repetida completa ("buen… bueno")
        const gap = words[j].start - words[j - 1].end;
        if (nw[i].length >= 2 && nw[j] !== nw[i] && nw[j].startsWith(nw[i]) && gap < 1.0) { hit = j; break; }
        // fragmento que Whisper escribió distinto ("ha… hacer"): corto, mismas 2 primeras letras que la palabra siguiente
        if (nw[i].length >= 2 && nw[j] !== nw[i] && nw[j].length >= nw[i].length + 2 && nw[i].slice(0, 2) === nw[j].slice(0, 2) && (words[i].end - words[i].start) <= 0.35 && gap < 0.8) { hit = j; break; }
        // misma palabra dicha dos veces seguidas ("que que"): se queda la última
        if (nw[i].length >= 1 && nw[j] === nw[i] && gap < 0.8) { hit = j; break; }
        continue;
      }
      if (j + L > n) continue;
      let ok = true;
      for (let t = 0; t < L - 1 && ok; t++) ok = nw[i + t] === nw[j + t];
      if (ok && close(nw[i + L - 1], nw[j + L - 1])) { hit = j; break; }
    }
    if (hit > 0) { for (let k = i; k < hit; k++) out.add(k); i = hit; } else i++;
  }
  return out;
}

/** Marca como "sospechosos" arranques sueltos (1–3 palabras) separados del resto por pausas. No se quitan solos. */
export function markSuspects(words, gapSec = 0.5) {
  // La confianza baja es una señal para revisar, nunca una orden de borrar audio.
  words.forEach((w) => { if (Number.isFinite(w.confidence) && w.confidence < 0.45 && !w.x) w.s = true; });
  const groups = [];
  let cur = [];
  words.forEach((w, i) => {
    if (cur.length && w.start - words[cur[cur.length - 1]].end > gapSec) { groups.push(cur); cur = []; }
    cur.push(i);
  });
  if (cur.length) groups.push(cur);
  groups.forEach((g, gi) => {
    const lim = gi === 0 ? 3 : 2;
    if (g.length <= lim && groups.length > 1 && words.length > g.length + 4) g.forEach((i) => { if (!words[i].x) words[i].s = true; });
  });
}

/** Plan a partir de las palabras (las marcadas con `x` se sacan del video, subtítulos y cortes). */
function subtractRanges(ranges, holes) {
  let out = ranges.map((r) => ({ ...r }));
  for (const keep of holes) {
    const next = [];
    for (const r of out) {
      if (keep.e <= r.s || keep.s >= r.e) { next.push(r); continue; }
      if (keep.s > r.s) next.push({ ...r, e: keep.s });
      if (keep.e < r.e) next.push({ ...r, s: keep.e });
    }
    out = next;
  }
  return out.filter((r) => r.e - r.s >= 1 / 60);
}

export function planFromWords({ audio16k, sr = 16000, words, fillers, duration, sensitivity = 'normal', seed = 1, manualCuts = [], wordCard = true, stripFillers = true, maxWords = null, protect = [] }) {
  const cfg = CUT_PRESETS[sensitivity] || CUT_PRESETS.normal;
  const requested = words.filter((w) => !w.x);
  const cutOverlap = (w, c) => Math.min(w.end, c.e) - Math.max(w.start, c.s) >= 1 / 60;
  const manualCutWords = (w) => manualCuts.some((c) => cutOverlap(w, c));
  const candidates = requested.filter((w) => !manualCutWords(w));
  const restored = requested.filter((w) => w.k).map((w) => ({ s: Math.max(0, w.start - 1 / 30), e: Math.min(duration, w.end + 1 / 30) }));
  // Muletillas que Benjamin recuperó (k): su audio se conserva y no se corta como muletilla.
  const keptFillers = fillers.filter((f) => f.k).map((f) => ({ s: f.start, e: f.end }));
  // Whisper a veces comprime una palabra a unos pocos ms (p. ej. "leer" en 50 ms) y el resto
  // de lo que se dijo queda sin palabra y se corta. Se le da una duración mínima verosímil.
  const timed = candidates.map((w, idx) => {
    const len = String(w.text || w.raw || '').replace(/[^\p{L}]/g, '').length;
    const need = Math.min(0.5, 0.07 * len);
    if (len < 3 || w.end - w.start >= need) return w;
    const next = candidates[idx + 1];
    const end = Math.min(w.start + need, next ? next.start : duration, duration);
    return end > w.end ? { ...w, end } : w;
  });
  // `protect`: tramos que Benjamin recuperó/achicó en la línea de tiempo: no se cortan solos (los cortes manuales sí mandan).
  const protectR = (protect || []).filter((r) => Number.isFinite(r.s) && Number.isFinite(r.e) && r.e > r.s).map((r) => ({ s: r.s, e: r.e }));
  let cuts = subtractRanges(detectCuts(audio16k, sr, timed, fillers.filter((f) => !f.k), duration, cfg), [...restored, ...keptFillers, ...protectR]);
  const keptManualCuts = subtractRanges(manualCuts, restored);
  if (keptManualCuts.length) cuts = mergeCutRanges([...cuts, ...keptManualCuts.map((m) => ({ s: m.s, e: m.e, on: true }))]);
  // Palabras tachadas (repetidas o quitadas a mano): su audio se corta SIEMPRE, no solo el texto.
  // Se respeta el audio de las palabras vecinas que sí quedan (sus tiempos tienen prioridad).
  const forced = subtractRanges(
    words.filter((w) => w.x && !w.k).map((w) => ({ s: w.start, e: w.end, on: true })),
    [...requested.map((w) => ({ s: w.start, e: w.end })), ...restored, ...protectR],
  );
  if (forced.length) cuts = mergeCutRanges([...cuts, ...forced]);
  // Un corte manual o automático no debe dejar palabras sin audio dentro del subtítulo.
  // Ignora solapamientos menores a medio cuadro: la salida se cuantiza a 30 fps
  // y un roce de pocos milisegundos en un borde no debe borrar una palabra entera.
  const cutWords = (w) => cuts.some((c) => cutOverlap(w, c));
  const active = candidates.filter((w) => w.k || !cutWords(w));
  const chunks = active.map((w) => ({ text: w.raw, timestamp: [w.start, w.end] }));
  const { phrases } = buildPhrases(chunks, { stripFillers, maxWords });
  return replan({ phrases, words, fillers, cuts, duration, seed, wordCard });
}

/** Plan completo desde audio mono 16k + chunks de Whisper.
 * `skipRepeats` = true no marca tomas repetidas para cortarlas automáticamente (lo usa
 * Conversación: con dos personas hablando, detectar "repeticiones" podría terminar
 * cortando a la otra persona en vez de una toma repetida real). */
export function makePlan({ audio16k, sr = 16000, chunks, duration, sensitivity = 'normal', seed = 1, wordCard = true, stripFillers = true, skipRepeats = false, maxWords = null, manualCuts = [] }) {
  const { words, fillers } = buildPhrases(chunks, { stripFillers, maxWords });
  if (!skipRepeats) detectRepeats(words).forEach((i) => { words[i].x = 'rep'; });
  markSuspects(words);
  const plan = planFromWords({ audio16k, sr, words, fillers, duration, sensitivity, seed, wordCard, stripFillers, maxWords, manualCuts });
  return manualCuts.length ? { ...plan, manualCuts } : plan;
}

/** Re-plan tras revisar: removed = índices que Benjamin quiere fuera; edits = {índice: texto}; times = {índice: {start,end}} (mover palabra/subtítulo); manualCuts = [{s,e}] cortes libres que dibujó en la línea de tiempo. */
export function editPlan({ audio16k, sr = 16000, words, fillers, duration, sensitivity = 'normal', seed = 1, removed, restored = new Set(), edits = {}, times = {}, manualCuts = [], wordCard = true, maxWords = null, protect = [] }) {
  const ws = words.map((w, i) => {
    const c = { ...w };
    if (removed.has(i)) c.x = c.x || 'user'; else delete c.x;
    if (restored.has(i) && !removed.has(i)) c.k = true; else delete c.k;
    const t = edits[i];
    if (typeof t === 'string' && t.trim() && stripPunct(t.trim()) !== stripPunct(w.raw || w.text)) {
      const tail = (String(w.raw || '').match(/[.?!…,;:]+$/) || [''])[0];
      c.text = stripPunct(t.trim()); c.raw = t.trim() + (/[.?!…,;:]$/.test(t.trim()) ? '' : tail); c.e = true;
    }
    const tm = times[i];
    if (tm && Number.isFinite(tm.start) && Number.isFinite(tm.end) && tm.end - tm.start > 0.02) {
      c.start = Math.max(0, tm.start); c.end = Math.min(duration, tm.end);
    }
    return c;
  });
  const keepIntervals = ws.filter((w) => w.k && !w.x).map((w) => ({ s: Math.max(0, w.start - 1 / 30), e: Math.min(duration, w.end + 1 / 30) }));
  const keptManualCuts = subtractRanges(manualCuts, keepIntervals);
  const plan = planFromWords({ audio16k, sr, words: ws, fillers, duration, sensitivity, seed, manualCuts: keptManualCuts, wordCard, maxWords, protect });
  return { ...plan, manualCuts: keptManualCuts, protect };
}

/** Recalcula keep/zooms/apoyos a partir de frases y cortes (también para re-render tras revisión).
 * `wordCard` = false apaga por completo las tarjetas de palabra para ESTE video (Benjamin lo elige por video). */
export function replan({ phrases, words = [], fillers = [], cuts, duration, seed = 1, zoomEvents: fixedZooms = null, wordCardEvents: fixedWordCards = null, wordCard = true }) {
  const { keep, outDuration } = keepFromCuts(cuts, duration);
  const clean = phrases.filter((p) => !p.auto);
  const zoomEvents = fixedZooms || generateZooms({ phrases: clean, keep, outDuration, seed });
  const all = withAutoSupport(clean, zoomEvents, keep);
  const wordCardEvents = wordCard ? (fixedWordCards || generateWordCards({ words, keep, outDuration, seed })) : [];
  return { phrases: all, words, fillers, cuts, keep, outDuration, zoomEvents, wordCardEvents, duration, seed };
}
