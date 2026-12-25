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
    cmd = ['ffmpeg', '-v', 'error', '-ss', f'{start:.4f}', '-i', inp, '-vf', f'{vf},fps={fps},scale=in_color_matrix=bt709:in_range=tv:flags=bicubic+accurate_rnd+full_chroma_int', '-frames:v', str(count),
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
    sample = 10                                  # muestras por segundo (movimiento medido cada 0,1 s)
    fr = frames(a.input, a.vf_small, 0, int(a.duration * sample), sample, (256, 256))
    area, cx, cy = [], [], []
    for f in fr:
        m = person_mask(model, f) > 0.5
        ys, xs = np.nonzero(m)
        area.append(float(m.mean()))
        cx.append(float(xs.mean()) / 256 if len(xs) else 0.5)
        cy.append(float(ys.mean()) / 256 if len(ys) else 0.5)
    area, cx, cy = np.array(area), np.array(cx), np.array(cy)
    n = len(area)
    win = sample                                 # ventana de 1 s
    cands = []                                   # (inicio s, área media, movimiento)
    for i in range(0, n - win + 1):
        seg = area[i:i + win]
        if seg.min() < 0.03:                     # no hay persona
            continue
        if seg.max() / max(seg.min(), 1e-6) > 1.3:  # se mueve demasiado: no es un plano estable
            continue
        mean = float(seg.mean())
        motion = float(np.abs(np.diff(seg)).sum() / mean + np.abs(np.diff(cx[i:i + win])).sum() + np.abs(np.diff(cy[i:i + win])).sum())
        cands.append((i / sample, mean, motion))
    if len(cands) < 3:
        return {'ok': False, 'reason': 'No encontré 3 planos estables', 'areas': area.round(3).tolist()}
    x = np.log(np.array([c[1] for c in cands]))
    cen = np.quantile(x, [0.15, 0.5, 0.85])
    for _ in range(30):
        lab = np.argmin(np.abs(x[:, None] - cen[None]), axis=1)
        new = np.array([x[lab == k].mean() if (lab == k).any() else cen[k] for k in range(3)])
        if np.allclose(new, cen):
            break
        cen = new
    order = np.argsort(-cen)                     # 0 = más grande (cerca), 2 = más chico (fondo)

    rng = np.random.default_rng(a.seed if a.seed is not None else None)
    limit_s = None if a.hook_only else 0.35 * a.duration - 1

    def pick(key, vary=False):
        picks, areas = [], []
        for k in order:
            idx = [i for i in range(len(cands)) if lab[i] == k]
            if vary and limit_s is not None:
                early = [i for i in idx if cands[i][0] <= limit_s]
                idx = early or idx
            if not idx:
                return None, None
            idx.sort(key=key)
            if vary:                              # varía: sortea entre las mejores tomas (las más quietas) de ese plano
                top = idx[:max(3, min(14, int(np.ceil(len(idx) * 0.5))))]
                j = int(rng.choice(top))
            else:
                j = idx[0]
            picks.append(round(cands[j][0], 2))
            areas.append(round(cands[j][1], 3))
        return picks, areas

    # sortea entre las mejores tomas de cada plano (cada video sale distinto); si no se puede, la más quieta
    picks, areas = pick(lambda i: (cands[i][2], cands[i][0]), vary=True)
    if picks is None:
        return {'ok': False, 'reason': 'Faltan planos distintos', 'areas': area.round(3).tolist()}
    mode = 'variado'
    if not a.hook_only and max(picks) + 1 > 0.35 * a.duration:
        picks, areas = pick(lambda i: cands[i][0])
        mode = 'primera toma estable'
    if max(areas) / max(min(areas), 1e-6) < 1.25:
        return {'ok': False, 'reason': 'Los 3 planos se ven del mismo tamaño', 'areas': area.round(3).tolist()}
    return {'ok': True, 'starts': picks, 'areas': areas, 'mode': mode}


# ── altura del mentón: para poner los subtítulos donde nunca tapen la boca ──
def face_line(a):
    cas = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
    fps = 2
    fr = frames(a.input, a.vf_small_cover, a.start, int(a.duration * fps), fps, (270, 480))
    chins = []
    for f in fr:
        g = cv2.cvtColor(f, cv2.COLOR_BGR2GRAY)
        fs = cas.detectMultiScale(g, 1.1, 5, minSize=(40, 40))
        if len(fs):
            x, y, w, h = max(fs, key=lambda r: r[2] * r[3])
            chins.append((y + h) / 480.0)
    if not chins:
        return {'ok': False}
    return {'ok': True, 'chin': float(np.percentile(chins, 95)), 'n': len(chins)}


# ── título estilo recorte de papel ──
def title_layers(text, font_path, seed=7):
    """4 estados de vibración (alfa 0..1, 1080x1920). Cada letra tiene su deformación y giro fijos;
    en cada estado suma un giro mínimo propio (-1,8° a +1,8°). La forma no cambia."""
    from PIL import Image, ImageDraw, ImageFont
    rng = np.random.default_rng(seed)
    cap_target = 260.0
    probe = ImageFont.truetype(font_path, 200)
    cap200 = probe.getbbox('H')[3] - probe.getbbox('H')[1]
    base_size = 200 * cap_target / cap200
    lines = [l.strip().upper() for l in text.replace('\r', '').split('\n') if l.strip()] or [text.upper()]

    def width_at(line, size):
        f = ImageFont.truetype(font_path, size)
        cap = f.getbbox('H')[3] - f.getbbox('H')[1]
        sp, wsp = 0.045 * cap, 0.30 * cap
        wd = 0.0
        for ch in line:
            wd += wsp if ch == ' ' else f.getlength(ch) + sp
        return wd - sp
    widths = [width_at(l, base_size) for l in lines]
    maxw = 0.9 * W
    target = min(maxw, max(widths))
    sizes = [base_size * (target / w if (len(lines) > 1 or w > maxw) else 1.0) for w in widths]

    letters = []                                 # (tile L, cx, cy, w, h, fixed_rot, extras[4], corner offsets)
    y = 0.15 * H                                 # borde superior al 15 % de la altura
    for line, size in zip(lines, sizes):
        f = ImageFont.truetype(font_path, size)
        bb = f.getbbox('H')
        cap = bb[3] - bb[1]
        sp, wsp = 0.045 * cap, 0.30 * cap
        wline = width_at(line, size)
        x = (W - wline) / 2
        for ch in line:
            if ch == ' ':
                x += wsp
                continue
            adv = f.getlength(ch)
            gb = f.getbbox(ch)
            gw, gh = max(2, int(gb[2] - gb[0])), max(2, int(gb[3] - gb[1]))
            tile = Image.new('L', (gw + 4, gh + 4), 0)
            ImageDraw.Draw(tile).text((2 - gb[0], 2 - gb[1]), ch, font=f, fill=255)
            top = y + (gb[1] - bb[1])             # alinea por la altura de mayúscula
            letters.append(dict(
                tile=np.asarray(tile, np.float32) / 255.0, cx=x + gw / 2, cy=top + gh / 2, w=gw + 4, h=gh + 4,
                rot=float(rng.uniform(-3, 3)), extra=[float(rng.uniform(-1.8, 1.8)) for _ in range(4)],
                off=[(float(rng.uniform(-0.06, 0.06)), float(rng.uniform(-0.07, 0.07))) for _ in range(4)]))
            x += adv + sp
        y += cap * 1.12

    layers = []
    for st in range(4):
        canvas = np.zeros((H, W), np.float32)
        for L in letters:
            w, h = L['w'], L['h']
            src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
            base = [(-w / 2, -h / 2), (w / 2, -h / 2), (w / 2, h / 2), (-w / 2, h / 2)]
            dst = np.float32([[L['cx'] + base[k][0] + L['off'][k][0] * w, L['cy'] + base[k][1] + L['off'][k][1] * h] for k in range(4)])
            ang = np.deg2rad(L['rot'] + L['extra'][st])
            c, s_ = np.cos(ang), np.sin(ang)
            ctr = np.float32([L['cx'], L['cy']])
            d = dst - ctr
            dst = np.stack([d[:, 0] * c - d[:, 1] * s_, d[:, 0] * s_ + d[:, 1] * c], 1) + ctr
            M = cv2.getPerspectiveTransform(src, dst.astype(np.float32))
            warped = cv2.warpPerspective(L['tile'], M, (W, H), flags=cv2.INTER_CUBIC, borderValue=0)
            canvas = np.maximum(canvas, warped)
        layers.append(canvas)
    return layers


def render(a):
    plan = json.load(open(a.plan))
    model = load_model(a.model)
    layers = title_layers(plan['title'], a.font, plan.get('seed', 7))
    enc = subprocess.Popen(
        ['ffmpeg', '-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-',
         '-vf', (f'scale={a.out_w}:{a.out_h}:flags=bicubic+accurate_rnd,' if a.out_w != W else '') + 'scale=out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int',
         '-c:v', 'libx264', '-preset', a.preset, '-crf', str(a.crf), '-profile:v', 'high', '-level', '4.2', '-pix_fmt', 'yuv420p', '-r', str(FPS), '-g', '60',
         '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', a.out],
        stdin=subprocess.PIPE)
    k = 0
    for start in plan['starts']:
        fr = frames(a.input, a.vf, start, FPS, FPS, (W, H))
        if len(fr) < FPS:                         # el plano se acabó antes: repite el último cuadro
            fr += [fr[-1]] * (FPS - len(fr))
        for f in fr:
            m = person_mask(model, f)
            m = np.clip((m - 0.35) / 0.3, 0, 1)   # borde más firme
            m = cv2.GaussianBlur(m, (0, 0), 1.2)
            al = layers[(k // 3) % 4]             # 4 estados, cada 3 cuadros
            t = (al * (1 - m))[..., None]
            out = f.astype(np.float32) * (1 - t) + 255.0 * t
            enc.stdin.write(np.clip(out, 0, 255).astype(np.uint8).tobytes())
            k += 1
    enc.stdin.close()
    if enc.wait() != 0:
        sys.exit('ffmpeg falló al codificar el gancho')


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('cmd', choices=['detect', 'render', 'face'])
    ap.add_argument('--input', required=True)
    ap.add_argument('--vf', default=f'scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H}')
    ap.add_argument('--vf-small', dest='vf_small', default='scale=256:256')
    ap.add_argument('--duration', type=float, default=0)
    ap.add_argument('--start', type=float, default=0)
    ap.add_argument('--vf-small-cover', dest='vf_small_cover', default='scale=270:480:force_original_aspect_ratio=increase,crop=270:480')
    ap.add_argument('--model', required=True)
    ap.add_argument('--plan')
    ap.add_argument('--font')
    ap.add_argument('--out')
    ap.add_argument('--hook-only', dest='hook_only', action='store_true')
    ap.add_argument('--seed', type=int, default=None)
    ap.add_argument('--out-w', dest='out_w', type=int, default=W)
    ap.add_argument('--out-h', dest='out_h', type=int, default=H)
    ap.add_argument('--crf', type=int, default=12)
    ap.add_argument('--preset', default='slower')
    a = ap.parse_args()
    if a.cmd == 'detect':
        print(json.dumps(detect(a)))
    elif a.cmd == 'face':
        print(json.dumps(face_line(a)))
    else:
        render(a)
