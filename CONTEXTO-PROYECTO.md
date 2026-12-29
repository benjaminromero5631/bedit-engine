# B Edit — contexto del proyecto

## Propósito

B Edit es el sistema personal de edición automática de videos cortos verticales del usuario. El flujo principal está pensado para videos talking head: se sube el original a Google Drive, n8n lo envía al motor, el motor genera el montaje y el usuario revisa, corrige y descarga el resultado desde `/review`.

## Principios de producto acordados

- Priorizar automatización para reducir el tiempo de edición y permitir procesar muchos videos.
- No cortar palabras ni frases de forma que cambie el sentido. Los cortes automáticos deben quitar silencios y muletillas con precisión; el usuario quiere cortes relativamente firmes, y controles manuales por palabra y línea de tiempo.
- Revisar los borradores antes de publicarlos. No marcar un video como publicado sin acción del usuario.
- Mantener sistemas y bibliotecas independientes para que nuevas funciones no rompan el flujo Talking Head.
- No inventar contenido visual ni modificar el sentido del material del usuario.

## Flujo Talking Head

- Entrada habitual: video vertical de celular, español, normalmente de hasta un minuto. Algunos iPhone generan HEVC/HDR; el motor debe normalizar para previsualización/render cuando sea necesario.
- Transcripción Whisper con edición manual de texto, recuperación de palabras eliminadas y edición/sincronización temporal.
- Render MP4 vertical 1080×1920, 30 fps.
- Subtítulos centrados, Montserrat ExtraBold, minúsculas según configuración; respetar saltos de línea ingresados manualmente. Estilo blanco con sombra/legibilidad sobria.
- Cortes automáticos de silencios y muletillas, zooms suaves y poco frecuentes, voz prioritaria y música de fondo. Música debe comenzar desde el primer segundo aproximadamente y poder cambiarse o desactivarse.
- Revisión con estados Pendientes, Listos, Publicados y Eliminados; edición manual y descarga individual. Se añadió botón «Descargar todos» en Listos; inicia descargas separadas y cambia esos trabajos a Publicados.
- Los videos de `/jobs/:id/result` deben servirse inline para reproducirse en el navegador; los enlaces de descarga pueden mantener comportamiento de descarga explícito.

## Talking Head con gancho (diciembre 2026, reemplaza al Talking Head anterior)

- Se subió a la página `/review` con «Subir video con gancho»: un video + título. Si no hay título, se procesa normal (cortes + subtítulos).
- Gancho de 3 s: 3 planos de 1 s con cortes secos, en orden cerca → de pie → al fondo. Los planos se detectan por el tamaño de la silueta (primera toma estable de cada plano) y se pueden corregir en el panel «Gancho» del video; el cuerpo empieza donde termina el último plano (editable).
- Título (Anton, equivalente libre de Helvetica Neue Condensed Black; mayúsculas, letras de 260 px, borde superior al 15 %, estilo recorte de papel con 4 estados de vibración cada 3 cuadros) DETRÁS de la persona (segmentación local `models/selfie_segmentation.tflite` vía ai-edge-litert; `hook.py`/`hookRender.js`); desaparece al segundo 3. Gancho mudo; color sutil igual en gancho y cuerpo.
- Después del gancho: cortes de silencio/muletillas (última toma en repeticiones), zooms automáticos, tarjetas de palabra y subtítulos de UNA palabra (Inter Bold 68 px, blancos, sombra difuminada, a la altura del cuello medida con la cara; 52,5 % por defecto). Cortes: -42 dBFS cada 5 ms, 0,05 s de margen, une huecos ≤0,12 s. Sonido -14 LUFS, pico -1,5 dB; sin música. Whisper medium. Revisión en vista previa 720x1280 (rápida); al aprobar se exporta 1080x1920 a máxima calidad (CRF 12, preset slower, AAC 320k) y recién entonces se avisa a n8n/Drive.
- Collage se eliminó (código y datos). «Unir clips» y los formatos Frase + B-roll y Conversación siguen igual.

## Modo Frase + B-roll

- Sección separada en `/phrase-broll`, con biblioteca de clips propios etiquetados, selección aleatoria y edición manual de tomas, frases y música.
- El usuario ingresa una frase fija centrada, se crea un video vertical de 8–10 segundos con música, sin voz/subtítulos automáticos. Puede variar cada toma aproximadamente entre 1 y 2,5 segundos.
- Respetar literalmente espacios y saltos de línea de la frase; centrar el bloque sin colapsar los saltos escritos.
- Permitir cola de generación con opción de editar/eliminar elementos de la cola. No subir duplicados a la biblioteca.
- Las etiquetas describen tanto contexto como detalles visuales (por ejemplo gym, caminando, face, night).

## Infraestructura conocida

- Repositorio público: https://github.com/benjaminromero5631/bedit-engine
- Motor en Easypanel; interfaz principal en `/review`; modo frase en `/phrase-broll`.
- n8n conecta Google Drive Entrada → motor → Google Drive Borradores/Listos y notificación por webhook.
- Nunca guardar tokens/credenciales en el repositorio ni incluir datos de usuario en logs/documentación pública.

## Pendientes / cautelas actuales

- Corregir y desplegar el workflow activo de n8n para que, antes de subir un nuevo resultado a Drive, busque archivos existentes del mismo nombre en la carpeta destino y los mueva a la papelera; luego suba la versión nueva. Esto debe preservar las credenciales, expresión del nombre y carpeta existentes.
- En una sesión anterior el workflow «B Edit · automático» fue despublicado para intentar editarlo, pero no se pudo completar el cambio. Confirmar su estado actual en n8n y volver a publicarlo después de editar para restaurar el procesamiento.
- Un arreglo local se subió a `main` para servir los MP4 del editor inline y facilitar previsualización. El usuario indicó que pulsó Implementar en Easypanel; la reproducción debe confirmarse por el usuario.
- Mantener separados los formatos Green Screen y Frase + B-roll de Talking Head. Pantalla compartida fue considerada y luego descartada; no volver a agregarla sin petición explícita.

## Forma de colaborar

- El usuario prefiere cambios rápidos, directos y con bajo consumo de tokens.
- Para cambios autorizados, implementar y desplegar cuando sea posible. El usuario pidió que no se hagan verificaciones adicionales salvo que las solicite; respetar esto y evitar pruebas exploratorias innecesarias.
- Comunicar con claridad qué quedó hecho y qué bloqueo concreto impide terminar. No afirmar que algo está desplegado si solo se subió a GitHub.

## Subida en 2 archivos (dic-2026)
- `/review` → "Nuevo video": Título (obligatorio) + Adjuntar gancho + Adjuntar cuerpo + Enviar. Se pueden seguir agregando; quedan en cola (cliente) y luego en la cola serial del servidor. Drive queda obsoleto.
- `POST /jobs/gancho` (multipart: title, gancho, cuerpo). El video del gancho (≤60 s) solo trae los 3 planos (detección automática, sin fallback); el cuerpo es el video completo (bodyStart=0).
- Tarjetas de palabra: solo 1 de cada 3 videos (`pickWordCardDefault(1/3)`).
- Los jobs viejos de un solo archivo siguen funcionando.

## Cortes mejorados (dic-2026)
- Whisper con `vad_filter=False` + prompt de muletillas; se descartan segmentos inventados (no_speech_prob alto).
- Sonidos tipo tos/"ahem" se tratan como muletilla; palabras cortas (≤3 letras) de más de 0,8 s se cortan.
- Preset `gancho`: revisión final que quita pausas internas > 0,25 s (`maxInnerPause`).
- `POST /jobs/reprocess-pending`: reprocesa desde cero los Pendientes con la lógica nueva.

## Sonidos del gancho (dic-2026)
- Los 3 s del gancho llevan sonidos generados con ffmpeg (sin descargas): golpe grave suave al inicio y un whoosh en cada cambio de plano (1 s y 2 s). Nivel muy bajo (≈ -39 LUFS, pico ≈ -27 dBFS; la voz va a -14 LUFS). Ajustable con la variable `HOOK_SFX_DB` (por defecto -12).

## Repeticiones y palabras a medias (dic-2026)
- `detectRepeats` ahora también quita: fragmentos de ≥2 letras que son inicio de la palabra siguiente ("ha… hacer"), fragmentos cortos (≤0,35 s) que Whisper escribió distinto pero comparten las 2 primeras letras, y la misma palabra repetida seguida ("que que"). Se queda siempre la última.

## 2026-12-23 — Quitar palabras: corte de audio forzado
- plan.js `planFromWords`: toda palabra con `x` (repetida automática o quitada a mano) y sin `k` se corta del audio siempre (respetando los tiempos de las vecinas que quedan). Antes solo se sacaba del texto y el audio podía seguir sonando.
- review.js: en "Quitar palabras" una palabra gris (ya cortada) se puede quitar de verdad: gris → rojo (corte forzado) → verde (recuperada) → gris.

## 2026-12-23 — Caso "leer" (palabra cortada a la mitad)
- Causa: Whisper dio "eh" 0,92 s (muletilla larga) y "leer" solo 50 ms; el resto de "leer" quedaba sin palabra y se cortaba.
- plan.js: palabras de ≥3 letras con duración implausible (<0,07 s por letra) se extienden hasta ese mínimo (máx 0,5 s, sin pasar a la siguiente palabra) antes de calcular cortes.
- Muletillas (las "eh" grises) ahora son clicables en /review: tocar = recuperar su audio (`fillersKeep` en POST /jobs/:id/edit → `f.k` en project.fillers; planFromWords no las corta).

## 2026-12-24 — Programar en Zernio al aprobar
- zernio.js (nuevo, copiado en el Dockerfile): al aprobar un video se sube el final.mp4 a Zernio (presign + PUT) y se programa en Instagram + TikTok en el próximo horario fijo libre. Se activa solo si existe `ZERNIO_API_KEY`.
- Env: `ZERNIO_API_KEY` (obligatoria), `ZERNIO_SLOTS` (def. "12:00,19:00"), `ZERNIO_TZ` (def. America/Santiago), `ZERNIO_PLATFORMS` (def. "instagram,tiktok"), `ZERNIO_BASE` (solo pruebas).
- Flujo: review.js muestra un cuadro de texto (descripción) al aprobar → POST /jobs/:id/state {state:'aprobado', caption}; con gancho se programa al terminar la exportación final (fireApproveHook → scheduleInZernio). Estado en job.zernio {status, postId, scheduledFor, platforms|error}; aviso por ntfy.
- Pendiente verificar con cuenta real: que Instagram publique el video como Reel (Zernio no documenta un tipo "reel").
- 2026-12-24: TikTok lleva siempre el texto fijo `ZERNIO_TIKTOK_CAPTION` (def. "ig: benjaromerozl" (sin arroba) + línea en blanco + hashtags claude/ia/inteligenciaartificial/chatgpt/negociosdigitales) vía customContent; Instagram usa el texto que escribe al aprobar (obligatorio). Videos ya aprobados sin programar muestran un cuadro de texto + botón "Programar en Instagram + TikTok". Opción "Publicar ahora".
- 2026-12-24: Descripción de Instagram AUTOMÁTICA: si al aprobar el cuadro está vacío, `autoCaption` (zernio.js) arma 2 bloques con las primeras frases habladas que quedan en el video (máx. 200 caracteres entre ambos, cortando en frase o palabra completa) + CTA fijo "Sígueme para más" (cambiable con `ZERNIO_IG_CTA`; vacío = sin CTA). El texto escrito a mano sigue mandando. El cuadro ya no es obligatorio.
- 2026-12-24: Al enviarse a Zernio el video pasa solo de "Listos" a "Publicados" (job.published=true). Al aprobar se eligen redes (Instagram/TikTok) con casillas; `platforms` en el job → `only` en scheduleVideo. Solo TikTok no necesita texto de Instagram.
- 2026-12-24: Hora puntual opcional al aprobar (campo "Hora" → job.scheduleAt "HH:MM" en hora de ZERNIO_TZ, próxima ocurrencia ≥5 min); sin hora usa los horarios fijos.
- 2026-12-24: En posts solo de TikTok, el texto general (content) también es el fijo de TikTok (nunca el de Instagram) y no se genera texto de Instagram. Aprobar con force:true limpia job.zernio para reprogramar.
- 2026-12-24: scheduleAt también acepta fecha exacta "YYYY-MM-DD HH:MM" (hora de ZERNIO_TZ).
- 2026-12-25: Casilla "Enviar a borradores de TikTok" al aprobar → tiktokSettings.draft=true (Creator Inbox, entrega inmediata; se publica desde la app para elegir sonido). Pendiente verificar si Zernio rellena la descripción en el borrador.
- Música en videos con gancho: ahora se puede elegir pista (selector del review) y se mezcla sobre todo el video, gancho incluido; el render con gancho aplica la música tras pegar el gancho.
- Música: ahora se asigna AL AZAR (sin repetir la última) a todo video, también con gancho; un re-render conserva la pista del render anterior. Elegir pista a mano en el review sigue funcionando.
- Música: campo 'Empezar la canción en: m:ss' en el review (junto al selector); se guarda en options.musicStart y los re-renders lo respetan.
- Música: al SUBIR una canción se abre un recortador (player + 'Empezar aquí') y se guarda ya cortada, permanente; botón ✂ en cada pista para cortar las ya subidas (POST /music con start, POST /music/:name/trim). Se quitó el campo 'Empezar la canción en'.
- Review: se restauró la línea de tiempo (arrastrar sobre el audio = corte manual para borrar espacios que no se detectaron; bordes arrastrables, se alinea a palabras). Recortador de música ahora con inicio Y final.
- Línea de tiempo de cortes manuales con precisión: audio a 10 ms, palabras en su momento exacto, franjas verdes ✂ = silencios detectados del audio real (1 click corta), zoom, botones 'Inicio/Fin del corte aquí' con el video, y corregido el desfase de 3 s en videos con gancho (hookOffset).
- Review: la línea de tiempo (cortes manuales) va ARRIBA, al lado del video, y el video queda fijo (sticky) al bajar por las palabras.
- Review: vista previa instantánea de cortes (reproduce el video original saltándose cortes automáticos+manuales+palabras quitadas, sin render; botón 'Ver con mis cortes'; al crear un corte reproduce 1.5 s antes/después para verificarlo, desactivable). El color (hookGrade) ya se aplica igual al gancho y al cuerpo.
- Fix vista previa: el salto de cortes también funciona al pulsar play a mano (antes solo con la reproducción automática); aviso si el cursor está dentro de un tramo cortado.
- 2026-12-25: franjas amarillas (cortes automáticos) editables en la línea de tiempo: arrastrar bordes (achicar/agrandar), ✕ Recuperar, lista «Cortes automáticos» con « » y ↺; se guarda como project.protect (plan.js planFromWords/editPlan, pipeline editJob, POST /edit {protect}); la vista previa instantánea también los respeta.
- 2026-12-25: calidad: hook.py convertía BGR↔YUV con matriz bt601 (colores del gancho desviados vs cuerpo; rojo 51→42 en prueba) → ahora bt709/tv explícito en lectura y codificación; letras del título con INTER_CUBIC; CRF final del cuerpo 17→14 (Dockerfile X264_CRF=14, render.js y conversacionRender.js).
- 2026-12-25: música 3 dB más baja (MUSIC_BELOW_DB 18→21).
- 2026-12-25: etiqueta libre por video (job.label): POST /jobs/:id/label, caja en la pantalla de revisión (guarda al salir/Enter), se ve en la lista (🏷) y persiste en jobs.
- 2026-12-25: gancho variado: hook.py detect sortea (seed aleatoria desde hookRender.detectHook) entre las mejores tomas más quietas de cada plano (antes siempre la más quieta → todos iguales); sin gancho aparte limita a la parte inicial (0.35·dur). Probado con áreas sintéticas: 8 semillas → 8 combinaciones distintas.
- 2026-12-25: volumen de la música: default 26 dB bajo la voz (antes 21) + control por video (slider en panel Música, POST /jobs/:id/music {musicBelow}, options.musicBelow persiste en re-renders; aplica rápido con applyMusicOnly).
- 2026-12-25: botón 'Re-renderizar sin tocar cortes' en Pendientes (POST /jobs/rerender-pending): re-encola rerender con project.json tal cual y borra hook_plan.json para rearmar el gancho con las mismas tomas (color/calidad nuevos).
- 2026-12-26: POST /jobs/hook-resort-pending: para pendientes con video de gancho aparte, re-detecta tomas (sorteo nuevo, distintas a las actuales), actualiza hook.starts y re-renderiza; no toca cortes del cuerpo.
- 2026-12-29: Frase + B-roll: límite de frase 120→400; caja de texto manipulable con el mouse en la vista previa (mover, agrandar por esquinas, ensanchar por lados, estirar arriba/abajo), guardada en draft.textBox y usada al renderizar (drawPhrase).
- 2026-12-29: Frase + B-roll: panel 'Publicar en redes' en el editor del borrador (Instagram/TikTok, fecha y hora opcional, publicar ahora, borradores de TikTok, texto); POST /phrase-broll/drafts/:id/publish vía Zernio; al terminar pasa a Publicados.
