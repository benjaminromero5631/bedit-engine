// Programa en Zernio (Instagram + TikTok) el video que Benjamin aprueba.
// Se activa solo si existe ZERNIO_API_KEY. Horarios fijos: ZERNIO_SLOTS="12:00,19:00" (hora de ZERNIO_TZ, por defecto America/Santiago).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
// En el contenedor cuts.js vive en ./core/; en el repo está en la raíz.
const { keepFromCuts } = await import('./core/cuts.js').catch(() => import('./cuts.js'));

const BASE = process.env.ZERNIO_BASE || 'https://zernio.com/api/v1';
const key = () => process.env.ZERNIO_API_KEY || '';
export const zernioEnabled = () => !!key();
const tz = () => process.env.ZERNIO_TZ || 'America/Santiago';
const slotList = () => (process.env.ZERNIO_SLOTS || '12:00,19:00').split(',').map((s) => s.trim()).filter((s) => /^\d{1,2}:\d{2}$/.test(s));
// TikTok lleva siempre la misma descripción (configurable con ZERNIO_TIKTOK_CAPTION; \n = salto de línea).
const tiktokCaption = () => (process.env.ZERNIO_TIKTOK_CAPTION || 'ig: benjaromerozl\n\n#claude #ia #inteligenciaartificial #chatgpt #negociosdigitales').replace(/\\n/g, '\n');
const platforms = () => (process.env.ZERNIO_PLATFORMS || 'instagram,tiktok').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

async function z(method, url, body) {
  const res = await fetch(BASE + url, {
    method, headers: { authorization: 'Bearer ' + key(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error('Zernio ' + res.status + ': ' + String(data.error || data.message || text).slice(0, 300));
  return data;
}

function tzOffsetMs(zone, date) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(date.getTime() / 1000) * 1000;
}
function localToUtc(y, m, d, hh, mm, zone) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const t = guess - tzOffsetMs(zone, new Date(guess));
  return new Date(guess - tzOffsetMs(zone, new Date(t)));
}

/** Próxima ocurrencia de una hora puntual "HH:MM" (hora de ZERNIO_TZ), a ≥5 min de ahora. */
export function nextAt(hhmm, now = new Date()) {
  const full = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));   // fecha exacta: "2026-12-26 19:00"
  if (full) {
    const t = localToUtc(+full[1], +full[2], +full[3], +full[4], +full[5], tz());
    if (t.getTime() < now.getTime() + 5 * 60000) throw new Error('Esa fecha y hora ya pasó: ' + hhmm);
    return t;
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m || +m[1] > 23 || +m[2] > 59) throw new Error('Hora no válida: ' + hhmm);
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz(), year: 'numeric', month: '2-digit', day: '2-digit' });
  for (let add = 0; add < 3; add++) {
    const [y, mo, d] = f.format(new Date(now.getTime() + add * 86400000)).split('-').map(Number);
    const t = localToUtc(y, mo, d, +m[1], +m[2], tz());
    if (t.getTime() >= now.getTime() + 5 * 60000) return t;
  }
  throw new Error('No se pudo calcular la hora');
}

/** Primer horario fijo libre (futuro, a ≥15 min de ahora y a ≥10 min de otro post ya programado). */
export function nextSlot(taken = [], now = new Date()) {
  const zone = tz();
  const slots = slotList().map((s) => s.split(':').map(Number)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!slots.length) throw new Error('ZERNIO_SLOTS no tiene horarios válidos');
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  for (let add = 0; add < 60; add++) {
    const [y, m, d] = f.format(new Date(now.getTime() + add * 86400000)).split('-').map(Number);
    for (const [hh, mm] of slots) {
      const t = localToUtc(y, m, d, hh, mm, zone);
      if (t.getTime() < now.getTime() + 15 * 60000) continue;
      if (taken.some((x) => Math.abs(x - t.getTime()) < 10 * 60000)) continue;
      return t;
    }
  }
  throw new Error('No encontré un horario libre en los próximos 60 días');
}

async function upload(file) {
  const st = await fsp.stat(file);
  const pre = await z('POST', '/media/presign', { filename: path.basename(file), contentType: 'video/mp4' });
  const up = await fetch(pre.uploadUrl, {
    method: 'PUT', headers: { 'content-type': 'video/mp4', 'content-length': String(st.size) },
    body: Readable.toWeb(fs.createReadStream(file)), duplex: 'half', signal: AbortSignal.timeout(20 * 60000),
  });
  if (!up.ok) throw new Error('Subida del video a Zernio falló (' + up.status + ')');
  return pre.publicUrl;
}

/** Sube el video final y lo deja programado en el próximo horario libre. Devuelve {postId, scheduledFor, platforms}. */
export async function scheduleVideo({ file, caption, publishNow = false, only = null, at = null, draft = false }) {
  const want = (Array.isArray(only) && only.length) ? platforms().filter((p) => only.includes(p)) : platforms();
  if (!want.length) throw new Error('No hay redes elegidas');
  const acc = await z('GET', '/accounts');
  const list = (acc.accounts || acc || []).filter((a) => a.isActive !== false);
  const chosen = want.map((p) => list.find((a) => a.platform === p)).filter(Boolean);
  const missing = want.filter((p) => !chosen.find((a) => a.platform === p));
  if (missing.length) throw new Error('En Zernio no está conectada la cuenta de: ' + missing.join(', '));
  let taken = [];
  try {
    const sc = await z('GET', '/posts?status=scheduled&limit=100');
    taken = (sc.posts || []).map((p) => Date.parse(p.scheduledFor)).filter(Number.isFinite);
  } catch { /* si falla la lectura, igual se programa */ }
  const now = publishNow || draft;   // el borrador se entrega al tiro al buzón de TikTok
  const when = now ? new Date() : (at ? nextAt(at) : nextSlot(taken));
  const url = await upload(file);
  const body = {
    profileId: (chosen[0].profileId && typeof chosen[0].profileId === 'object') ? (chosen[0].profileId._id || chosen[0].profileId.id) : chosen[0].profileId,
    // Si solo va a TikTok, el texto general también es el fijo de TikTok (así Instagram nunca se cuela en TikTok).
    content: chosen.every((a) => a.platform === 'tiktok') ? tiktokCaption() : (caption || ''),
    mediaItems: [{ type: 'video', url }],
    platforms: chosen.map((a) => ({ platform: a.platform, accountId: a._id, ...(a.platform === 'tiktok' ? { customContent: tiktokCaption() } : {}) })),
    ...(now ? { publishNow: true } : { scheduledFor: when.toISOString(), timezone: tz() }),
  };
  if (chosen.some((a) => a.platform === 'tiktok')) {
    body.tiktokSettings = {
      privacy_level: 'PUBLIC_TO_EVERYONE', allow_comment: true, allow_duet: true, allow_stitch: true,
      commercial_content_type: 'none', content_preview_confirmed: true, express_consent_given: true,
      media_type: 'video', auto_add_music: false, video_made_with_ai: false,
      ...(draft ? { draft: true } : {}),   // Creator Inbox: llega a Notificaciones del sistema de TikTok y se publica desde la app
    };
  }
  const out = await z('POST', '/posts', body);
  const post = out.post || out;
  return { postId: post._id || post.id || null, scheduledFor: when.toISOString(), platforms: chosen.map((a) => a.platform), ...(draft ? { draft: true } : {}) };
}

/** Descripción de Instagram automática: dos bloques con tus primeras frases habladas (máx. `max` caracteres entre ambos)
 * y, si existe ZERNIO_IG_CTA, un CTA fijo al final. Usa solo palabras que quedan en el video final. */
export function autoCaption(project, { max = 200, cta = process.env.ZERNIO_IG_CTA ?? 'Sígueme para más' } = {}) {
  const words = project?.words || [];
  const dur = project?.info?.duration;
  const keep = project?.cuts && dur ? keepFromCuts(project.cuts, dur).keep : null;
  const kept = (w) => {
    if (w.x) return false;
    if (!keep) return true;
    const len = Math.max(w.end - w.start, 0.001);
    const inside = keep.reduce((sum, k) => sum + Math.max(0, Math.min(w.end, k.e) - Math.max(w.start, k.s)), 0);
    return w.k || inside / len >= 0.5;
  };
  const text = words.filter(kept).map((w) => String(w.text || '').trim()).filter(Boolean).join(' ')
    .replace(/\s+([,.;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
  const cutAtWord = (t, n) => {
    if (t.length <= n) return t;
    const cut = t.slice(0, n - 1);
    const sp = cut.lastIndexOf(' ');
    return (sp > 20 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–]+$/, '') + '…';
  };
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const sentences = (text.match(/[^.!?¿¡]*[.!?]+|[^.!?]+$/g) || []).map((x) => x.trim()).filter((x) => x.length > 1);
  const blocks = [];
  let used = 0;
  for (const sRaw of sentences) {
    if (blocks.length >= 2) break;
    const room = max - used - (blocks.length ? 2 : 0);
    if (sRaw.length <= room) { blocks.push(cap(sRaw)); used += sRaw.length + (blocks.length > 1 ? 2 : 0); continue; }
    if (!blocks.length) blocks.push(cap(cutAtWord(sRaw, max)));
    else if (room >= 30) blocks.push(cap(cutAtWord(sRaw, room)));
    break;
  }
  if (!blocks.length && text) blocks.push(cap(cutAtWord(text, max)));
  if (cta.trim()) blocks.push(cta.trim().replace(/\\n/g, '\n'));
  return blocks.join('\n\n');
}
