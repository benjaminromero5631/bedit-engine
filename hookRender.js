// Gancho de 3 planos con el título DETRÁS de la persona (formato Talking Head nuevo).
// Todo local y gratis: hook.py (segmentación de persona con ai-edge-litert + ffmpeg).
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './media.js';
import { PRESET } from './core/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const W = 1080, H = 1920, FPS = 30;
export const HOOK_SECONDS = 3;          // 3 planos de 1 s
export const HOOK_PLAN_FILE = 'hook_plan.json';

async function firstExisting(list) {
  for (const f of list) { try { await fs.access(f); return f; } catch {} }
  throw new Error('No se encontró ' + list.join(' ni '));
}
const script = () => firstExisting([path.join(here, '..', 'python', 'hook.py'), path.join(here, 'hook.py')]);
const model = () => firstExisting([path.join(here, '..', 'models', 'selfie_segmentation.tflite'), path.join(here, 'models', 'selfie_segmentation.tflite')]);
const font = () => firstExisting([path.join(here, '..', 'fonts', 'anton.ttf'), path.join(here, 'anton.ttf')]);

/** Mismo encuadre que el render principal (cubrir 1080x1920) y, si el video es HDR, el mismo tonemap. */
export function hookFilter(info, small = false) {
  const hdr = info.hdr && (process.env.HDR_MODE || 'tonemap') === 'tonemap';
  const tm = hdr ? ',zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p' : '';
  const pre = tm ? tm.slice(1) + ',' : '';
  return small ? `${pre}scale=256:256` : `${pre}scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},${PRESET.hookGrade}`;
}

/** Busca solo los 3 planos (cerca / de pie / al fondo) por el tamaño de la silueta. */
export async function detectHook({ input, info, hookOnly = false }) {
  const py = process.env.PYTHON || 'python3';
  const limit = Math.min(info.duration, 60);
  const { stdout } = await run(py, ['-I', await script(), 'detect', '--input', input, '--duration', String(limit), '--model', await model(),
    '--vf-small', hookFilter(info, true), ...(hookOnly ? ['--hook-only'] : [])]);
  return JSON.parse(stdout.toString().trim().split('\n').pop());
}

/** Altura (0..1) del mentón más bajo del cuerpo: para que los subtítulos nunca tapen la boca. */
export async function detectChin({ input, info, start }) {
  const py = process.env.PYTHON || 'python3';
  const dur = Math.max(1, Math.min(info.duration - start, 60));
  const { stdout } = await run(py, ['-I', await script(), 'face', '--input', input, '--start', String(start), '--duration', String(dur), '--model', await model(), '--vf-small-cover',
    `${hookFilter(info, true).replace(/scale=256:256$/, '')}scale=270:480:force_original_aspect_ratio=increase,crop=270:480`]);
  return JSON.parse(stdout.toString().trim().split('\n').pop());
}

/** Arma dir/hook.mp4 (3 s, 1080x1920, 30 fps, con su audio). Reusa el anterior si el plan no cambió. */
export async function buildHook({ dir, input, info, hook, signal, preview = false }) {
  const plan = { title: hook.title, starts: hook.starts, seed: 7, v: 2, preview };
  const planPath = path.join(dir, HOOK_PLAN_FILE);
  const out = path.join(dir, 'hook.mp4');
  try {
    if (JSON.stringify(JSON.parse(await fs.readFile(planPath, 'utf8'))) === JSON.stringify(plan)) { await fs.access(out); return out; }
  } catch {}
  const vOnly = path.join(dir, 'hook_v.mp4');
  const py = process.env.PYTHON || 'python3';
  const planTmp = path.join(dir, 'hook_plan_tmp.json');
  await fs.writeFile(planTmp, JSON.stringify(plan));
  await run(py, ['-I', await script(), 'render', '--input', input, '--vf', hookFilter(info), '--model', await model(), '--plan', planTmp, '--font', await font(), '--out', vOnly,
    ...(preview ? ['--out-w', '720', '--out-h', '1280', '--crf', '23', '--preset', 'veryfast'] : ['--crf', '12', '--preset', 'slower'])]);
  if (signal?.aborted) throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
  // el gancho va mudo
  const voice = path.join(dir, 'hook_voice.wav');
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(HOOK_SECONDS), '-c:a', 'pcm_f32le', voice]);
  await run('ffmpeg', ['-y', '-v', 'error', '-i', vOnly, '-i', voice, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', String(HOOK_SECONDS), '-movflags', '+faststart', out]);
  await fs.rename(planTmp, planPath);
  return out;
}

/** Pega el gancho delante del cuerpo ya renderizado (body.mp4 + body voice.wav) y deja `outputFile`. */
export async function prependHook({ dir, bodyFile, bodyVoice, outputFile = 'final.mp4', audioK = '320k' }) {
  const list = path.join(dir, 'hook_concat.txt');
  await fs.writeFile(list, `file '${path.join(dir, 'hook.mp4')}'\nfile '${bodyFile}'\n`);
  const vcat = path.join(dir, 'hook_vcat.mp4');
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-an', '-c:v', 'copy', vcat]);
  const tmp = path.join(dir, `hook_final_${Date.now()}.mp4`);
  await run('ffmpeg', ['-y', '-v', 'error', '-i', vcat, '-i', path.join(dir, 'hook_voice.wav'), '-i', bodyVoice,
    '-filter_complex', '[1:a][2:a]concat=n=2:v=0:a=1,aresample=48000[a]', '-map', '0:v', '-map', '[a]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', audioK, '-ar', '48000', '-movflags', '+faststart', tmp]);
  await fs.rename(tmp, path.join(dir, outputFile));
  await fs.rm(vcat, { force: true });
}
