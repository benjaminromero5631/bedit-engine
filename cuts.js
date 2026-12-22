// Cortes automáticos: se queda con lo que hablas y quita el resto (silencios, "eh", "mmm").
// Usa la energía del audio + los tiempos de las palabras de Whisper (para no comerse palabras suaves).

export const CUT_CFG = {
  hop: 0.01,            // s por cuadro de energía
  aboveFloorDb: 14,     // exige más diferencia sobre el ruido para conservar audio sin voz
  thrMinDb: -42,        // límites del umbral (dBFS)
  thrMaxDb: -32,
  closeGap: 0.12,       // une menos los huecos para recortar pausas internas con mayor precisión
  minBlip: 0.08,        // ruidos muy breves no cuentan como voz
  wordPadBefore: 0.02,
  wordPadAfter: 0.04,
  speechGuardBefore: 0.06,
  speechGuardAfter: 0.06,
  padLead: 0.025,       // deja un margen corto antes de hablar
  padTail: 0.045,       // deja un margen corto al terminar
  minCut: 0.06,         // también permite quitar pausas breves
  fillerShrink: 0.03,
  snapWordsToEnergy: true,  // ajusta inicio/fin de cada palabra al sonido real (Whisper suele alargarlas)
  requireWords: true,   // true: solo se queda lo que coincide con palabras entendidas (ignora ruidos de fondo)
};

// Sensibilidad: qué tan agresivo es el corte
export const CUT_PRESETS = {
  suave:  { ...CUT_CFG, aboveFloorDb: 8,  padLead: 0.14, padTail: 0.22, closeGap: 0.4 },
  normal: { ...CUT_CFG },
  fuerte: { ...CUT_CFG, aboveFloorDb: 16, thrMaxDb: -30, closeGap: 0.07, wordPadBefore: 0.015, wordPadAfter: 0.025, speechGuardBefore: 0.04, speechGuardAfter: 0.04, padLead: 0.015, padTail: 0.025, minCut: 0.05, requireWords: true },
  // Talking Head con gancho: umbral fijo -42 dBFS medido cada 5 ms, 0,05 s antes y después de cada tramo, une huecos de 0,12 s o menos
  gancho: { ...CUT_CFG, maxInnerPause: 0.25, hop: 0.005, thrMinDb: -42, thrMaxDb: -42, aboveFloorDb: 0, padLead: 0.05, padTail: 0.05, closeGap: 0.12, minCut: 0.12 },
  // Formato "Conversación": dos personas hablando, se deja bastante más aire entre frases
  // (~0,4-0,5s en total, sumando el padTail del tramo anterior y el padLead del siguiente)
  // y se acerca menos al borde del silencio (closeGap más grande) para no mordisquear
  // pausas naturales de una conversación en vivo.
  conversacion: { ...CUT_CFG, padLead: 0.22, padTail: 0.28, closeGap: 0.5 },
};

export function frameDb(audio, sr, hop) {
  const n = Math.floor(audio.length / (sr * hop));
  const win = Math.round(sr * hop * 2);
  const hopS = Math.round(sr * hop);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = i * hopS;
    const b = Math.min(audio.length, a + win);
    let s = 0;
    for (let j = a; j < b; j++) s += audio[j] * audio[j];
    const rms = Math.sqrt(s / Math.max(1, b - a));
    out[i] = 20 * Math.log10(rms + 1e-9);
  }
  return out;
}

function mergeIntervals(iv, gap = 0) {
  iv.sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of iv) {
    if (b <= a) continue;
    const last = out[out.length - 1];
    if (last && a - last[1] <= gap) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function subtract(iv, holes) {
  let out = iv.map((x) => [x[0], x[1]]);
  for (const [ha, hb] of holes) {
    const next = [];
    for (const [a, b] of out) {
      if (hb <= a || ha >= b) { next.push([a, b]); continue; }
      if (ha > a) next.push([a, ha]);
      if (hb < b) next.push([hb, b]);
    }
    out = next;
  }
  return out;
}

/**
 * @param {Float32Array} audio  mono, `sr` Hz
 * @param {{start:number,end:number}[]} words  palabras reales (sin muletillas)
 * @param {{start:number,end:number}[]} fillers  muletillas detectadas (se cortan)
 * @returns {{s:number,e:number,on:boolean}[]} cortes (lo que se quita)
 */
export function detectCuts(audio, sr, words, fillers, duration, cfg = CUT_CFG) {
  if (!audio || !audio.length || !duration) return [];
  const db = frameDb(audio, sr, cfg.hop);
  const sorted = Array.from(db).sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.1)] ?? -60;
  const thr = Math.min(cfg.thrMaxDb, Math.max(cfg.thrMinDb, floor + cfg.aboveFloorDb));

  // 1) tramos con voz por energía
  let voiced = [];
  let start = -1;
  for (let i = 0; i <= db.length; i++) {
    const on = i < db.length && db[i] > thr;
    if (on && start < 0) start = i;
    if (!on && start >= 0) { voiced.push([start * cfg.hop, i * cfg.hop]); start = -1; }
  }
  voiced = mergeIntervals(voiced, cfg.closeGap).filter(([a, b]) => b - a >= cfg.minBlip);

  // 2) sumar las palabras que Whisper entendió (ajustadas al sonido real)
  const snapped = words.map((w) => {
    let a = w.start, b = w.end;
    if (cfg.snapWordsToEnergy) {
      const i0 = Math.max(0, Math.floor((w.start - 0.05) / cfg.hop));
      const i1 = Math.min(db.length - 1, Math.ceil((w.end + 0.12) / cfg.hop));
      let first = -1, last = -1;
      for (let i = i0; i <= i1; i++) if (db[i] > thr) { if (first < 0) first = i; last = i; }
      if (first >= 0) {
        if (first * cfg.hop > w.start + 0.02) a = first * cfg.hop;            // la palabra empezó después de lo que dice Whisper
        if ((last + 1) * cfg.hop < w.end - 0.02) b = (last + 1) * cfg.hop;    // y terminó antes
      }
    }
    return [a, b];
  });
  const wordIv = snapped.map(([a, b]) => [Math.max(0, a - cfg.wordPadBefore), Math.min(duration, b + cfg.wordPadAfter)]);
  if (cfg.requireWords) {
    // solo se queda la voz que coincide con palabras (con un margen); ruidos/respiros fuera de ellas = silencio
    const ext = wordIv.map(([a, b]) => [a - (cfg.speechGuardBefore ?? 0.12), b + (cfg.speechGuardAfter ?? 0.12)]);
    const clipped = [];
    for (const [a, b] of voiced) for (const [x, y] of ext) { const s = Math.max(a, x), e = Math.min(b, y); if (e - s > 0.02) clipped.push([s, e]); }
    voiced = mergeIntervals(clipped);
  }
  let keep = mergeIntervals([...voiced, ...wordIv]);

  // 3) sacar las muletillas
  const fillIv = fillers.map((f) => [f.start + cfg.fillerShrink, f.end - cfg.fillerShrink]).filter(([a, b]) => b > a);
  keep = subtract(keep, fillIv);

  // 4) respiro alrededor de lo que se queda (sin invadir muletillas)
  keep = keep.map(([a, b]) => [Math.max(0, a - cfg.padLead), Math.min(duration, b + cfg.padTail)]);
  keep = mergeIntervals(keep, cfg.minCut);
  keep = subtract(keep, fillers.map((f) => [f.start + 0.02, f.end - 0.02]).filter(([a, b]) => b > a));
  keep = mergeIntervals(keep, cfg.minCut);

  // 4b) revisión final: pausas largas que sigan dentro de lo que se queda (ej. palabra que Whisper alargó sobre un silencio)
  if (cfg.maxInnerPause) {
    const holes = [];
    let run = -1;
    for (let i = 0; i <= db.length; i++) {
      const quiet = i < db.length && db[i] <= thr;
      if (quiet && run < 0) run = i;
      if (!quiet && run >= 0) {
        const a = run * cfg.hop, b = i * cfg.hop;
        if (b - a > cfg.maxInnerPause) holes.push([a + cfg.padLead, b - cfg.padTail]);
        run = -1;
      }
    }
    keep = subtract(keep, holes.filter(([a, b]) => b > a));
    keep = mergeIntervals(keep, cfg.minCut);
  }

  if (!keep.length) return [];

  // 5) cortes = lo que no está en keep
  const cuts = [];
  let cur = 0;
  for (const [a, b] of keep) {
    if (a - cur >= cfg.minCut) cuts.push({ s: cur, e: a, on: true });
    cur = Math.max(cur, b);
  }
  if (duration - cur >= cfg.minCut) cuts.push({ s: cur, e: duration, on: true });
  return cuts;
}

/** Une cortes automáticos + cortes manuales (del usuario) en una sola lista sin solapes. */
export function mergeCutRanges(cuts) {
  const iv = cuts.filter((c) => c.on !== false).map((c) => [c.s, c.e]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of iv) {
    if (b <= a) continue;
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out.map(([s, e]) => ({ s, e, on: true }));
}

/** A partir de los cortes activos, devuelve los tramos que se quedan con su inicio en el video final. */
export function keepFromCuts(cuts, duration) {
  const active = cuts.filter((c) => c.on).sort((a, b) => a.s - b.s);
  const keep = [];
  let cur = 0, out = 0;
  for (const c of active) {
    if (c.s > cur) { keep.push({ s: cur, e: c.s, o: out }); out += c.s - cur; }
    cur = Math.max(cur, c.e);
  }
  if (duration > cur) { keep.push({ s: cur, e: duration, o: out }); out += duration - cur; }
  return { keep, outDuration: out };
}

export function srcToOut(keep, t) {
  if (!keep.length) return t;
  for (const k of keep) {
    // No desplazar palabras eliminadas al inicio del siguiente tramo: eso
    // hacía que la transcripción pareciera fuera de sincronía tras un corte.
    if (t >= k.s && t < k.e) return k.o + (t - k.s);
  }
  const last = keep[keep.length - 1];
  if (t === last.e) return last.o + (last.e - last.s);
  return -1;
}

export function outToSrc(keep, T) {
  if (!keep.length) return T;
  for (const k of keep) {
    if (T < k.o + (k.e - k.s)) return k.s + Math.max(0, T - k.o);
  }
  return keep[keep.length - 1].e;
}
