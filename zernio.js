// Programa en Zernio (Instagram + TikTok) el video que Benjamin aprueba.
// Se activa solo si existe ZERNIO_API_KEY. Horarios fijos: ZERNIO_SLOTS="12:00,19:00" (hora de ZERNIO_TZ, por defecto America/Santiago).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

const BASE = process.env.ZERNIO_BASE || 'https://zernio.com/api/v1';
const key = () => process.env.ZERNIO_API_KEY || '';
export const zernioEnabled = () => !!key();
const tz = () => process.env.ZERNIO_TZ || 'America/Santiago';
const slotList = () => (process.env.ZERNIO_SLOTS || '12:00,19:00').split(',').map((s) => s.trim()).filter((s) => /^\d{1,2}:\d{2}$/.test(s));
// TikTok lleva siempre la misma descripción (configurable con ZERNIO_TIKTOK_CAPTION; \n = salto de línea).
const tiktokCaption = () => (process.env.ZERNIO_TIKTOK_CAPTION || 'ig: @benjaromerozl\n\n#claude #ia #inteligenciaartificial #chatgpt #negociosdigitales').replace(/\\n/g, '\n');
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
export async function scheduleVideo({ file, caption, publishNow = false }) {
  const want = platforms();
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
  const when = publishNow ? new Date() : nextSlot(taken);
  const url = await upload(file);
  const body = {
    profileId: (chosen[0].profileId && typeof chosen[0].profileId === 'object') ? (chosen[0].profileId._id || chosen[0].profileId.id) : chosen[0].profileId,
    content: caption || '',
    mediaItems: [{ type: 'video', url }],
    platforms: chosen.map((a) => ({ platform: a.platform, accountId: a._id, ...(a.platform === 'tiktok' ? { customContent: tiktokCaption() } : {}) })),
    ...(publishNow ? { publishNow: true } : { scheduledFor: when.toISOString(), timezone: tz() }),
  };
  if (chosen.some((a) => a.platform === 'tiktok')) {
    body.tiktokSettings = {
      privacy_level: 'PUBLIC_TO_EVERYONE', allow_comment: true, allow_duet: true, allow_stitch: true,
      commercial_content_type: 'none', content_preview_confirmed: true, express_consent_given: true,
      media_type: 'video', auto_add_music: false, video_made_with_ai: false,
    };
  }
  const out = await z('POST', '/posts', body);
  const post = out.post || out;
  return { postId: post._id || post.id || null, scheduledFor: when.toISOString(), platforms: chosen.map((a) => a.platform) };
}
