// Gancho de 3 planos con el título DETRÁS de la persona (formato Talking Head nuevo).
// Todo local y gratis: hook.py (segmentación de persona con ai-edge-litert + ffmpeg).
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './media.js';
import { buildVoice } from './render.js';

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
const font = () => firstExisting([path.join(here, '..', 'fonts', 'montserrat-extrabold.ttf'), path.join(here, 'montserrat-extrabold.ttf')]);

/** Mismo encuadre que el render principal (cubrir 1080x1920) y, si el video es HDR, el mismo tonemap. */
export function hookFilter(info, small = false) {
  const hdr = info.hdr && (process.env.HDR_MODE || 'tonemap') === 'tonemap';
  const tm = hdr ? ',zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p' : '';
  const pre = tm ? tm.slice(1) + ',' : '';
  return small ? `${pre}scale=256:256` : `${pre}scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
}

/** Busca solo los 3 planos (cerca / de pie / al fondo) por el tamaño de la silueta. */
export async function detectHook({ input, info }) {
  const py = process.env.PYTHON || 'python3';
  const limit = Math.min(info.duration, 60);
  const { stdout } = await run(py, ['-I', await script(), 'detect', '--input', input, '--duration', String(limit), '--model', await model(),
    '--vf-small', hookFilter(info, true)]);
  return JSON.parse(stdout.toString().trim().split('\n').pop());
}

/** Arma dir/hook.mp4 (3 s, 1080x1920, 30 fps, con su audio). Reusa el anterior si el plan no cambió. */
export async function buildHook({ dir, input, info, hook, signal }) {
  const plan = { title: hook.title, starts: hook.starts, titleY: hook.titleY ?? 0.36, jitterPx: 4, jitterHz: 8, seed: 7 };
  const planPath = path.join(dir, HOOK_PLAN_FILE);
  const out = path.join(dir, 'hook.mp4');
  try {
    if (JSON.stringify(JSON.parse(await fs.readFile(planPath, 'utf8'))) === JSON.stringify(plan)) { await fs.access(out); return out; }
  } catch {}
  const vOnly = path.join(dir, 'hook_v.mp4');
  const py = process.env.PYTHON || 'python3';
  const planTmp = path.join(dir, 'hook_plan_tmp.json');
  await fs.writeFile(planTmp, JSON.stringify(plan));
  await run(py, ['-I', await script(), 'render', '--input', input, '--vf', hookFilter(info), '--model', await model(), '--plan', planTmp, '--font', await font(), '--out', vOnly]);
  if (signal?.aborted) throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
  const segs = plan.starts.map((s) => { const sf = Math.round(s * FPS); return { sf, ef: sf + FPS }; });
  const voice = path.join(dir, 'hook_voice.wav');
  await buildVoice(dir, input, info, { segs, frames: segs.length * FPS }, voice);
  await run('ffmpeg', ['-y', '-v', 'error', '-i', vOnly, '-i', voice, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', String(HOOK_SECONDS), '-movflags', '+faststart', out]);
  await fs.rename(planTmp, planPath);
  await fs.rm(path.join(dir, 'hook_voice_pre.wav'), { force: true });
  return out;
}

/** Pega el gancho delante del cuerpo ya renderizado (body.mp4 + body voice.wav) y deja `outputFile`. */
export async function prependHook({ dir, bodyFile, bodyVoice, outputFile = 'final.mp4' }) {
  const list = path.join(dir, 'hook_concat.txt');
  await fs.writeFile(list, `file '${path.join(dir, 'hook.mp4')}'\nfile '${bodyFile}'\n`);
  const vcat = path.join(dir, 'hook_vcat.mp4');
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-an', '-c:v', 'copy', vcat]);
  const tmp = path.join(dir, `hook_final_${Date.now()}.mp4`);
  await run('ffmpeg', ['-y', '-v', 'error', '-i', vcat, '-i', path.join(dir, 'hook_voice.wav'), '-i', bodyVoice,
    '-filter_complex', '[1:a][2:a]concat=n=2:v=0:a=1,aresample=48000[a]', '-map', '0:v', '-map', '[a]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', tmp]);
  await fs.rename(tmp, path.join(dir, outputFile));
  await fs.rm(vcat, { force: true });
}
