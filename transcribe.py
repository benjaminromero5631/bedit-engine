#!/usr/bin/env python3
"""Transcribe con faster-whisper y escribe chunks palabra por palabra:
[{"text": "hola", "timestamp": [0.12, 0.40]}, ...]  (mismo formato que usa la extensión)."""
import json, os, sys

def main():
    wav, out = sys.argv[1], sys.argv[2]
    from faster_whisper import WhisperModel
    size = os.environ.get("WHISPER_MODEL", "medium")
    threads = int(os.environ.get("WHISPER_THREADS", "0"))
    model = WhisperModel(size, device="cpu", compute_type=os.environ.get("WHISPER_COMPUTE", "int8"),
                         cpu_threads=threads, download_root=os.environ.get("WHISPER_CACHE", "/data/models"))
    segments, info = model.transcribe(
        wav, language=os.environ.get("WHISPER_LANG", "es"), word_timestamps=True,
        vad_filter=False,  # sin filtro de voz: así Whisper no se come muletillas ni sonidos (tos), y los cortamos nosotros
        beam_size=5, condition_on_previous_text=False,
        initial_prompt="Eh, mmm, este, o sea, eh...")  # ayuda a que no se coma las muletillas
    chunks = []
    for seg in segments:
        # sin VAD Whisper puede inventar texto sobre silencio/ruido: se descartan esos segmentos
        if getattr(seg, "no_speech_prob", 0) > 0.6 and getattr(seg, "avg_logprob", 0) < -1.0:
            continue
        for w in (seg.words or []):
            t = w.word.strip()
            if t:
                confidence = getattr(w, "probability", None)
                chunks.append({"text": t, "timestamp": [round(w.start, 3), round(w.end, 3)],
                               "confidence": round(float(confidence), 3) if confidence is not None else None})
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"language": info.language, "model": size, "chunks": chunks}, f, ensure_ascii=False)

if __name__ == "__main__":
    main()
