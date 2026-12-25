// Render final: cortes + zoom + subtítulos + audio parejo + música, todo con ffmpeg (CPU, calidad alta).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { PRESET } from './core/config.js';
import { drawOverlay, drawWordCard } from './core/draw.js';
import { outToSrc } from './core/cuts.js';
import { registerFonts } from './fonts.js';
import { run, lowPriority, alignFilter, measureLoudnorm, integratedLufs } from './media.js';

const FPS = 30;
const W = PRESET.output.width, H = PRESET.output.height;
const MUSIC_BELOW_DB = Number(process.env.MUSIC_BELOW_DB || 26);   // la música queda así de dB bajo la voz
const f4 = (x) => Number(x).toFixed(5);

/** Tramos que se quedan, alineados a la grilla de 30 fps (video y audio quedan con el mismo largo exacto). */
export function quantizeKeep(keep, duration) {
  const maxF = Math.floor(duration * FPS + 1e-6);
  const segs = [];
  for (const k of keep) {
    const sf = Math.max(0, Math.round(k.s * FPS));
    const ef = Math.min(maxF, Math.round(k.e * FPS));
    if (ef <= sf) continue;
    const last = segs[segs.length - 1];
    if (last && sf <= last.ef) last.ef = Math.max(last.ef, ef); else segs.push({ sf, ef });
  }
  let o = 0;
  for (const s of segs) { s.of = o; o += s.ef - s.sf; }
  return { segs, frames: o, keep: segs.map((s) => ({ s: s.sf / FPS, e: s.ef / FPS, o: s.of / FPS })) };
}
function zoomExpr(events) {
  if (!events.length) return '1';
  const terms = events.map((e) => {
    const d = e.t1 - e.t0, dz = f4(e.to - e.from);
    const p = `(t-${f4(e.t0)})/${f4(d)}`;
    const k = e.ease === 'out' ? `(1-pow(1-${p},3))` : `(0.5-0.5*cos(PI*${p}))`;
    return `if(lt(t,${f4(e.t0)}),0,if(lt(t,${f4(e.t1)}),${dz}*${k},${dz}))`;
  });
  return `(1+${terms.join('+')})`;
}

function videoGraph(info, q, zooms, brollEvents = [], firstBrollInput = 4, grade = '') {
  const base = Math.max(W / info.width, H / info.height);
  const W0 = info.width * base, H0 = info.height * base;
  const z = zoomExpr(zooms);
  const N = q.segs.length;
  // Cortar con split+trim+concat (mismo patrón que ya usa buildVoice() para el
  // audio) en vez de un único filtro select con un término between(n,a,b) por
  // tramo: en videos largos con muchos cortes (ej. Conversación) esa expresión
  // puede crecer a cientos/miles de términos y el parser de ffmpeg la rechaza
  // ("ffmpeg falló (1)"). split+trim+concat no tiene ese límite.
  const cutParts = [`[0:v]setpts=PTS-STARTPTS,fps=${FPS},${N > 1 ? `split=${N}` : 'null'}${q.segs.map((_, i) => `[cv${i}]`).join('')}`];
  q.segs.forEach((s, i) => {
    cutParts.push(`[cv${i}]trim=start_frame=${s.sf}:end_frame=${s.ef},setpts=PTS-STARTPTS[ct${i}]`);
  });
  cutParts.push(`${q.segs.map((_, i) => `[ct${i}]`).join('')}concat=n=${N}:v=1:a=0[vcut]`);
  const hdr = info.hdr && (process.env.HDR_MODE || 'tonemap') === 'tonemap';
  const tm = hdr
    ? ',zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p'
    : '';
  const graph = [
    ...cutParts,
    `[vcut]scale=w='trunc(${f4(W0)}*${z}/2)*2':h='trunc(${f4(H0)}*${z}/2)*2':eval=frame:flags=bicubic,`
    + `crop=${W}:${H}:'(trunc(${f4(W0)}*${z}/2)*2-${W})/2':'(trunc(${f4(H0)}*${z}/2)*2-${H})/2',format=yuv420p${tm}${grade ? ',' + grade : ''}[vz]`,
    `[vz][1:v]overlay=0:0:format=auto:eof_action=repeat,format=yuv420p[vsub]`,
  ];
  let prev = 'vsub';
  brollEvents.forEach((event, i) => {
    const at = f4(event.at), end = f4(event.at + event.duration), idx = firstBrollInput + i;
    graph.push(`[${idx}:v]trim=duration=${f4(event.duration)},setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=${FPS},format=yuv420p[br${i}]`);
    const out = i === brollEvents.length - 1 ? 'vout' : `vbr${i}`;
    graph.push(`[${prev}][br${i}]overlay=0:0:format=auto:eof_action=pass:shortest=0:enable='between(t,${at},${end})'[${out}]`);
    prev = out;
  });
  if (!brollEvents.length) graph[cutParts.length + 1] = '[vz][1:v]overlay=0:0:format=auto:eof_action=repeat,format=yuv420p[vout]';
  return graph;
}

export async function buildVoice(dir, input, info, q, voice = path.join(dir, 'voice.wav'), tp = -1) {
  const outDur = q.frames / FPS;
  const align = alignFilter(info);
  const pre = path.join(dir, `${path.basename(voice, '.wav')}_pre.wav`);
  const comp = 'acompressor=threshold=0.0501:ratio=3:attack=5:release=150:makeup=1:knee=2.8';
  let graph;
  const args = ['-y', '-v', 'error', '-nostats'];
  if (!info.hasAudio) {
    graph = `anullsrc=r=48000:cl=stereo,atrim=0:${f4(outDur)}[a]`;
  } else {
    const N = q.segs.length;
    const fade = 0.006;
    const parts = [`[0:a]${align},aresample=48000,aformat=channel_layouts=stereo,${N > 1 ? `asplit=${N}` : 'anull'}${q.segs.map((_, i) => `[a${i}]`).join('')}`];
    q.segs.forEach((s, i) => {
      const len = (s.ef - s.sf) / FPS;
      let f = `[a${i}]atrim=start=${f4(s.sf / FPS)}:end=${f4(s.ef / FPS)},asetpts=PTS-STARTPTS`;
      if (i > 0) f += `,afade=t=in:st=0:d=${fade}`;
      if (i < N - 1) f += `,afade=t=out:st=${f4(Math.max(0, len - fade))}:d=${fade}`;
      parts.push(`${f}[s${i}]`);
    });
    parts.push(`${q.segs.map((_, i) => `[s${i}]`).join('')}concat=n=${N}:v=0:a=1,apad=whole_dur=${f4(outDur)},atrim=end=${f4(outDur)},${comp}[a]`);
    graph = parts.join(';');
  }
  const script = path.join(dir, 'audio.graph');
  await fs.writeFile(script, graph);
  if (info.hasAudio) args.push('-i', input);
  // Pasar el grafo como argumento funciona en FFmpeg 5–9; FFmpeg 9 quitó
  // -filter_complex_script. Se conserva el archivo para diagnóstico.
  args.push('-filter_complex', graph, '-map', '[a]', '-ar', '48000', '-c:a', 'pcm_f32le', pre);
  await run('ffmpeg', args);
  const m = await measureLoudnorm(pre);
  if (!Number.isFinite(Number(m.input_i))) {   // tramo en silencio total: no hay nada que normalizar
    await run('ffmpeg', ['-y', '-v', 'error', '-i', pre, '-ar', '48000', '-c:a', 'pcm_f32le', voice]);
    return { voice, outDur, measured: m };
  }
  const ln = `loudnorm=I=-14:TP=${tp}:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  await run('ffmpeg', ['-y', '-v', 'error', '-i', pre, '-af', `${ln},aresample=48000,aformat=channel_layouts=stereo,alimiter=limit=${(10 ** ((tp - 0.5) / 20)).toFixed(3)}:level=disabled`, '-ar', '48000', '-c:a', 'pcm_f32le', voice]);
  return { voice, outDur, measured: m };
}

/** Arma el filtro de audio final: voz + música (opcional) de forma mezclada, o solo voz si no hay música. */
export async function musicAudioFilter(music, outDur, voiceLabel, musicIdx) {
  if (!music) return { filter: `[${voiceLabel}]aresample=48000,aformat=channel_layouts=stereo,anull[aout]`, musicArgs: [] };
  const mm = await measureLoudnorm(music.path);
  const below = Number.isFinite(Number(music.below)) && Number(music.below) > 0 ? Number(music.below) : MUSIC_BELOW_DB;
  const gain = Math.max(-45, Math.min(30, -14 - below - Number(mm.input_i)));
  const musicArgs = [...(music.start > 0 ? ['-ss', f4(music.start)] : []), '-stream_loop', '-1', '-i', music.path];
  const filter = `[${musicIdx}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${f4(outDur)},asetpts=PTS-STARTPTS,volume=${gain.toFixed(2)}dB,`
    + `afade=t=in:st=0:d=0.01,afade=t=out:st=${f4(Math.max(0, outDur - 1))}:d=1[m];`
    + `[${voiceLabel}]aresample=48000,aformat=channel_layouts=stereo[v];[v][m]amix=inputs=2:duration=first:dropout_transition=0,volume=2,alimiter=limit=0.89:level=disabled[aout]`;
  return { filter, musicArgs };
}

export async function renderVideo({ dir, input, info, plan, music, brollEvents = [], onProgress, signal, outputFile = 'final.mp4', voiceFile = 'voice.wav', hookMode = null }) {
  registerFonts();
  const q = quantizeKeep(plan.keep, info.duration);
  if (!q.frames) throw new Error('No quedó nada de video después de los cortes');
  const renderId = crypto.randomUUID();
  const voiceTmp = path.join(dir, `voice_${renderId}.wav`);
  const out = path.join(dir, `final_${renderId}.mp4`);
  const { voice, outDur } = await buildVoice(dir, input, info, q, voiceTmp, hookMode ? -1.5 : -1);
  if (signal?.aborted) {
    await Promise.all([fs.rm(voiceTmp, { force: true }), fs.rm(path.join(dir, `${path.basename(voiceTmp, '.wav')}_pre.wav`), { force: true })]);
    throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
  }
  onProgress?.(0.05);

  // música: [0]=input video, [1]=overlay rgba, [2]=voice, [3]=música (si hay)
  const { filter: audioFilter, musicArgs } = await musicAudioFilter(music, outDur, '2:a', 3);
  if (signal?.aborted) {
    await Promise.all([fs.rm(voiceTmp, { force: true }), fs.rm(path.join(dir, `${path.basename(voiceTmp, '.wav')}_pre.wav`), { force: true })]);
    throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
  }
  const firstBrollInput = 3 + (musicArgs.length ? 1 : 0);
  const preview = !!hookMode?.preview;          // vista previa 720x1280 rápida; la exportación va a máxima calidad
  const vg = videoGraph(info, q, plan.zoomEvents, brollEvents, firstBrollInput, hookMode ? PRESET.hookGrade : '');
  if (preview) vg.push('[vout]scale=720:1280:flags=bicubic,format=yuv420p[vsm]');
  const graph = [...vg, audioFilter].join(';');
  const script = path.join(dir, 'video.graph');
  await fs.writeFile(script, graph);

  const args = [
    '-y', '-v', 'error', '-nostats', '-progress', 'pipe:1',
    '-i', input,
    '-thread_queue_size', '64', '-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', `${W}x${H}`, '-framerate', String(FPS), '-i', 'pipe:0',
    '-i', voice, ...musicArgs,
    ...brollEvents.flatMap((event) => ['-stream_loop', '-1', '-i', event.file]),
    '-filter_complex', graph,
    '-map', preview ? '[vsm]' : '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', preview ? 'veryfast' : (hookMode ? 'slower' : (process.env.X264_PRESET || 'slow')), '-crf', preview ? '23' : (hookMode ? '12' : (process.env.X264_CRF || '14')),
    '-profile:v', 'high', '-level', '4.2', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-g', '60',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', preview ? '192k' : (hookMode ? '320k' : '192k'), '-ar', '48000',
    '-t', f4(outDur), '-movflags', '+faststart', out,
  ];
  const thr = process.env.THREADS ? ['-filter_complex_threads', process.env.THREADS] : [];
  args.splice(1, 0, ...thr);
  if (process.env.THREADS) args.splice(args.indexOf('-movflags'), 0, '-threads', process.env.THREADS);
  const [c0, a0] = lowPriority('ffmpeg', args);
  const ff = spawn(c0, a0, { stdio: ['pipe', 'pipe', 'pipe'] });
  const abortRender = () => ff.kill('SIGTERM');
  if (signal?.aborted) abortRender();
  else signal?.addEventListener('abort', abortRender, { once: true });
  let err = '';
  ff.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
  ff.stdout.on('data', (d) => {
    const m = String(d).match(/out_time_us=(\d+)/g);
    if (m) onProgress?.(0.05 + 0.95 * Math.min(1, Number(m[m.length - 1].split('=')[1]) / 1e6 / outDur));
  });
  const done = new Promise((res, rej) => {
    ff.on('error', rej);
    ff.on('close', (c) => (c === 0 && !signal?.aborted ? res() : rej(Object.assign(new Error(signal?.aborted ? 'Render cancelado' : `ffmpeg falló (${c})\n${err}`), { name: signal?.aborted ? 'AbortError' : 'Error' }))));
  });
  done.catch(() => {});
  let stdinErr = null;
  ff.stdin.on('error', (e) => { stdinErr = e; });

  // overlay: un cuadro RGBA por cuadro de salida (se reutiliza mientras no cambie nada)
  const cv = createCanvas(W, H);
  const g = cv.getContext('2d');
  const blank = Buffer.alloc(W * H * 4);
  let lastSig = null, lastBuf = blank;
  // formato con gancho: los subtítulos de una palabra van a la altura del cuello medida en este video
  const ps = hookMode?.subtitleY ? plan.phrases.map((p) => (p.style === 'palabra' ? { ...p, pos: { x: 0.5, y: hookMode.subtitleY } } : p)) : plan.phrases;
  const wc = plan.wordCardEvents || [];
  const pop = PRESET.highlight.popSec + 0.05;
  let wcIdx = 0;
  for (let i = 0; i < q.frames; i++) {
    if (stdinErr) break;
    const outT = (i + 0.5) / FPS;
    while (wcIdx < wc.length && outT >= wc[wcIdx].t1) wcIdx++;
    const card = wcIdx < wc.length && outT >= wc[wcIdx].t0 ? wc[wcIdx] : null;
    const tSrc = outToSrc(q.keep, outT);
    let sig, act = [], anim = '';
    if (card) {
      sig = 'wc:' + wcIdx;
    } else {
      for (let k = 0; k < ps.length; k++) {
        if (tSrc >= ps[k].start && tSrc < ps[k].end) { act.push(k); if (ps[k].kind === 'dest' && tSrc - ps[k].start < pop) anim = i; }
      }
      sig = act.length ? act.join(',') + '|' + anim : '';
    }
    if (sig !== lastSig) {
      lastSig = sig;
      if (card) {
        drawWordCard(g, W, H, card.text);
        const d = g.getImageData(0, 0, W, H).data;
        lastBuf = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
      } else if (!act.length) {
        lastBuf = blank;
      } else {
        drawOverlay(g, W, H, tSrc, ps);
        const d = g.getImageData(0, 0, W, H).data;
        lastBuf = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
      }
    }
    if (!ff.stdin.write(lastBuf)) await Promise.race([new Promise((r) => ff.stdin.once('drain', r)), done]);
  }
  ff.stdin.end();
  try {
    await done;
    if (signal?.aborted) throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
    const ln = await integratedLufs(out);
    if (signal?.aborted) throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
    await fs.rename(voiceTmp, path.join(dir, voiceFile));
    await fs.rename(out, path.join(dir, outputFile));
    return { file: path.join(dir, outputFile), frames: q.frames, duration: outDur, lufs: ln.lufs, peak: ln.peak, segments: q.segs.length };
  } catch (error) {
    await Promise.all([fs.rm(out, { force: true }), fs.rm(voiceTmp, { force: true })]);
    throw error;
  } finally {
    signal?.removeEventListener('abort', abortRender);
  }
}

/**
 * Cambia solo la música de un video ya renderizado, sin re-renderizar el video (rápido, ~segundos).
 * Reusa voice.wav del último render y el video de final.mp4 (copiado sin recodificar).
 */
export async function applyMusicOnly({ dir, outDur, music, audioK = '192k' }) {
  const voice = path.join(dir, 'voice.wav');
  const hookVoice = path.join(dir, 'hook_voice.wav');
  const finalPath = path.join(dir, 'final.mp4');
  const tmp = path.join(dir, `final_tmp_${Date.now()}.mp4`);
  try { await fs.access(voice); } catch { throw new Error('Este video no tiene un render previo del que partir'); }
  // con gancho: la pista limpia es el audio del gancho + la voz del cuerpo (la música cubre todo el video)
  let hasHook = false;
  try { await fs.access(path.join(dir, 'hook.mp4')); await fs.access(hookVoice); hasHook = true; } catch { /* sin gancho */ }
  // inputs: [0]=final.mp4 (solo su video), [1]=voice.wav (o [1]=hook_voice, [2]=voice), luego la música
  const { filter: musicFilter, musicArgs } = await musicAudioFilter(music, outDur, hasHook ? 'hv' : '1:a', hasHook ? 3 : 2);
  const audioFilter = hasHook ? `[1:a][2:a]concat=n=2:v=0:a=1,aresample=48000[hv];${musicFilter}` : musicFilter;
  const args = [
    '-y', '-v', 'error', '-nostats',
    '-i', finalPath, ...(hasHook ? ['-i', hookVoice] : []), '-i', voice, ...musicArgs,
    '-filter_complex', audioFilter,
    '-map', '0:v', '-map', '[aout]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', audioK, '-ar', '48000',
    '-t', f4(outDur), '-movflags', '+faststart', tmp,
  ];
  await run('ffmpeg', args);
  await fs.rename(tmp, finalPath);
  return { ok: true, musicName: music?.name || null };
}
