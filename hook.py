#!/usr/bin/env python3
"""Gancho de 3 planos con el título DETRÁS de la persona (todo local y gratis).

  hook.py detect --input V --vf VF --duration D --model M      -> JSON con los 3 planos detectados
  hook.py render --input V --vf VF --model M --plan P.json --out hook_v.mp4

Usa el modelo de segmentación de persona (selfie_segmentation.tflite, Apache-2.0) con
ai-edge-litert en CPU. La persona se recorta cuadro por cuadro y el título se pinta entre
el fondo y ella.
"""
import argparse, json, subprocess, sys
import numpy as np, cv2

W, H, FPS = 1080, 1920, 30


def load_model(path):
    from ai_edge_litert.interpreter import Interpreter
    it = Interpreter(model_path=path, num_threads=2)
    it.allocate_tensors()
    return it, it.get_input_details()[0]['index'], it.get_output_details()[0]['index']


def person_mask(model, bgr):
    """Máscara 0..1 de la persona, del tamaño del cuadro."""
    it, i_in, i_out = model
    h, w = bgr.shape[:2]
    x = cv2.resize(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB), (256, 256), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    it.set_tensor(i_in, x[None])
    it.invoke()
    m = it.get_tensor(i_out)[0, :, :, 0]
    return cv2.resize(m, (w, h), interpolation=cv2.INTER_CUBIC)


def frames(inp, vf, start, count, fps, size):
    """Lee `count` cuadros BGR desde `start` s, ya con el filtro `vf` (escala/recorte/tonemap)."""
    w, h = size
    cmd = ['ffmpeg', '-v', 'error', '-ss', f'{start:.4f}', '-i', inp, '-vf', f'{vf},fps={fps}', '-frames:v', str(count),
           '-pix_fmt', 'bgr24', '-f', 'rawvideo', '-']
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    n = w * h * 3
    out = []
    while len(out) < count:
        b = p.stdout.read(n)
        if len(b) < n:
            break
        out.append(np.frombuffer(b, np.uint8).reshape(h, w, 3))
    p.stdout.close()
    p.wait()
    return out


# ── detección de los 3 planos (cerca / de pie / al fondo) por tamaño de la silueta ──
def detect(a):
    model = load_model(a.model)
    sample = 6                                   # muestras por segundo
    fr = frames(a.input, a.vf_small, 0, int(a.duration * sample), sample, (256, 256))
    area = np.array([float((person_mask(model, f) > 0.5).mean()) for f in fr])
    n = len(area)
    win = sample                                 # ventana de 1 s
    cands = []
    for i in range(0, n - win + 1):
        seg = area[i:i + win]
        if seg.min() < 0.03:                     # no hay persona
            continue
        if seg.max() / max(seg.min(), 1e-6) > 1.3:  # se mueve demasiado: no es un plano estable
            continue
        cands.append((i / sample, float(seg.mean())))
    if len(cands) < 3:
        return {'ok': False, 'reason': 'No encontré 3 planos estables', 'areas': area.round(3).tolist()}
    # k-means (k=3) sobre log(área)
    x = np.log(np.array([c[1] for c in cands]))
    cen = np.quantile(x, [0.15, 0.5, 0.85])
    for _ in range(30):
        lab = np.argmin(np.abs(x[:, None] - cen[None]), axis=1)
        new = np.array([x[lab == k].mean() if (lab == k).any() else cen[k] for k in range(3)])
        if np.allclose(new, cen):
            break
        cen = new
    order = np.argsort(-cen)                     # 0 = más grande (cerca), 2 = más chico (fondo)
    picks, areas = [], []
    for k in order:
        idx = [i for i in range(len(cands)) if lab[i] == k]
        if not idx:
            return {'ok': False, 'reason': 'Faltan planos distintos', 'areas': area.round(3).tolist()}
        j = min(idx, key=lambda i: cands[i][0])  # la primera toma estable de ese plano
        picks.append(round(cands[j][0], 2))
        areas.append(round(cands[j][1], 3))
    if max(areas) / max(min(areas), 1e-6) < 1.25:
        return {'ok': False, 'reason': 'Los 3 planos se ven del mismo tamaño', 'areas': area.round(3).tolist()}
    return {'ok': True, 'starts': picks, 'areas': areas}


# ── título ──
def wrap_title(text, font_path, max_w, max_lines=3):
    from PIL import ImageFont
    words = text.upper().split()
    best = None
    for size in range(240, 60, -6):
        font = ImageFont.truetype(font_path, size)
        lines, cur = [], ''
        for w in words:
            t = (cur + ' ' + w).strip()
            if font.getlength(t) <= max_w:
                cur = t
            else:
                if cur:
                    lines.append(cur)
                cur = w
        if cur:
            lines.append(cur)
        if len(lines) <= max_lines and all(font.getlength(l) <= max_w for l in lines):
            best = (size, lines)
            break
    if best is None:
        font = ImageFont.truetype(font_path, 60)
        best = (60, [text.upper()])
    return best


def title_alpha(text, font_path, cy_pct):
    from PIL import Image, ImageDraw, ImageFont
    size, lines = wrap_title(text, font_path, W * 0.9)
    font = ImageFont.truetype(font_path, size)
    img = Image.new('L', (W, H), 0)
    d = ImageDraw.Draw(img)
    lh = size * 1.02
    top = H * cy_pct - lh * len(lines) / 2
    for i, ln in enumerate(lines):
        d.text((W / 2, top + lh * i + lh / 2), ln, font=font, fill=255, anchor='mm')
    return np.asarray(img, dtype=np.float32) / 255.0


def render(a):
    plan = json.load(open(a.plan))
    model = load_model(a.model)
    alpha = title_alpha(plan['title'], a.font, plan.get('titleY', 0.36))
    rng = np.random.default_rng(plan.get('seed', 7))
    amp = plan.get('jitterPx', 4)
    hz = plan.get('jitterHz', 8)
    enc = subprocess.Popen(
        ['ffmpeg', '-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-',
         '-c:v', 'libx264', '-preset', 'slow', '-crf', '17', '-profile:v', 'high', '-level', '4.2', '-pix_fmt', 'yuv420p', '-r', str(FPS), '-g', '60',
         '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', a.out],
        stdin=subprocess.PIPE)
    k = 0
    off = (0.0, 0.0)
    for start in plan['starts']:
        fr = frames(a.input, a.vf, start, FPS, FPS, (W, H))
        if len(fr) < FPS:                         # el plano se acabó antes: repite el último cuadro
            fr += [fr[-1]] * (FPS - len(fr))
        for f in fr:
            if k % max(1, round(FPS / hz)) == 0:
                off = (float(rng.uniform(-amp, amp)), float(rng.uniform(-amp, amp)))
            m = person_mask(model, f)
            m = np.clip((m - 0.35) / 0.3, 0, 1)   # borde más firme
            m = cv2.GaussianBlur(m, (0, 0), 1.2)
            al = cv2.warpAffine(alpha, np.float32([[1, 0, off[0]], [0, 1, off[1]]]), (W, H), flags=cv2.INTER_LINEAR, borderValue=0)
            t = (al * (1 - m))[..., None]
            out = f.astype(np.float32) * (1 - t) + 255.0 * t
            enc.stdin.write(np.clip(out, 0, 255).astype(np.uint8).tobytes())
            k += 1
    enc.stdin.close()
    if enc.wait() != 0:
        sys.exit('ffmpeg falló al codificar el gancho')


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('cmd', choices=['detect', 'render'])
    ap.add_argument('--input', required=True)
    ap.add_argument('--vf', default=f'scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H}')
    ap.add_argument('--vf-small', dest='vf_small', default='scale=256:256')
    ap.add_argument('--duration', type=float, default=0)
    ap.add_argument('--model', required=True)
    ap.add_argument('--plan')
    ap.add_argument('--font')
    ap.add_argument('--out')
    a = ap.parse_args()
    if a.cmd == 'detect':
        print(json.dumps(detect(a)))
    else:
        render(a)
