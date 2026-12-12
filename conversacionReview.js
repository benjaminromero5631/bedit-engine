// Página del formato "Conversación": aislada de Talking Head y de Collage (no toca
// review.js ni collageReview.js). Subida directa, video limpio para marcar clips,
// reasignar hablante por frase y renderizar cada clip marcado.
export const CONVERSACION_HTML = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Conversación · B Edit</title>
<style>
:root{--bg:#0e0f12;--card:#17191e;--line:#262a31;--tx:#e9ebef;--mut:#9299a5;--ac:#6ee7a8;--red:#f43f5e}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{display:flex;align-items:center;gap:12px;padding:14px 16px;border-bottom:1px solid var(--line)}
h1{font-size:17px;margin:0;flex:1}
button,a.btn{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--tx);padding:9px 13px;border-radius:10px;cursor:pointer;text-decoration:none}
button:disabled{opacity:.45;cursor:default}
button.pri{background:var(--ac);border-color:var(--ac);color:#06210f;font-weight:650}
button.dng{color:#fda4af}
main{max-width:980px;margin:auto;padding:16px}
.muted{color:var(--mut);font-size:13px}
.msg{color:var(--mut)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin:10px 0}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.field{background:#101216;color:var(--tx);border:1px solid var(--line);border-radius:9px;padding:9px 11px;font:inherit}
.progress{height:8px;background:#272a30;border-radius:99px;overflow:hidden}
.progress i{display:block;height:100%;background:var(--ac)}
video.player{width:100%;max-height:60vh;background:#000;border-radius:10px}
.clip-row,.phrase-row{display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid var(--line);flex-wrap:wrap}
.clip-row:last-child,.phrase-row:last-child{border-bottom:none}
.phrase-list{max-height:320px;overflow:auto;border:1px solid var(--line);border-radius:10px;padding:4px 8px}
.tag{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;font-weight:650;color:#111}
.auth{max-width:430px;margin:10vh auto;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
.auth input{width:100%;margin:10px 0}
.notice{padding:10px 12px;border:1px solid #6c581a;background:#2a2410;color:#ffe89a;border-radius:10px;margin:10px 0}
.item{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:8px 0;display:flex;justify-content:space-between;gap:10px;align-items:center;cursor:pointer}
</style></head><body>
<header><h1>Conversación</h1><a class="btn" href="/review">Volver a B-Edit</a><button id="refresh">Actualizar</button></header>
<main id="app"></main>
<script>
var TOKEN=''; try{TOKEN=localStorage.getItem('bedit_token')||''}catch(e){}
var app=document.getElementById('app');
var cur=null, poll=null, markStart=null, pendingSpeakerClicks=false;
function esc(s){return String(s==null?'':s).replace(/[&<>]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;'}[c]})}
function api(path,opts){opts=opts||{};opts.headers=Object.assign({Authorization:'Bearer '+TOKEN},opts.headers||{});return fetch(path,opts).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})})}
function fmt(t){t=Math.max(0,Number(t)||0);var m=Math.floor(t/60),s=(t%60).toFixed(1);return m+':'+(s<10?'0':'')+s}

function tokenForm(message){
  app.innerHTML='<section class="auth"><h2>Conecta con B Edit</h2>'+(message?'<p class="msg">'+esc(message)+'</p>':'')+'<form id="auth"><input class="field" id="tok" type="password" placeholder="Token de B Edit" required><button class="pri">Continuar</button></form></section>';
  document.getElementById('auth').onsubmit=function(e){e.preventDefault();TOKEN=document.getElementById('tok').value.trim();try{localStorage.setItem('bedit_token',TOKEN)}catch(x){}showList()};
}
function handleError(e){if(/401|No autorizado/i.test(e.message)){TOKEN='';try{localStorage.removeItem('bedit_token')}catch(x){}tokenForm('El token no fue aceptado.')}else app.innerHTML='<p class="msg">'+esc(e.message)+'</p><button onclick="showList()">Volver</button>'}

function showList(){
  clearInterval(poll); cur=null;
  if(!TOKEN){tokenForm('');return}
  app.innerHTML='<p class="msg">Cargando…</p>';
  api('/conversacion/sources').then(function(r){renderList(r.sources||[])}).catch(handleError);
}
function renderList(sources){
  var h='<section class="card"><b>Subir video de conversación</b><p class="muted">Video vertical de las dos personas, audio mezclado en una pista. Puede pesar varios GB y demorar en procesarse; te avisamos cuando el video limpio esté listo para marcar clips.</p>'+
    '<input type="file" id="upFile" accept="video/*" style="display:none"><input class="field" id="upTitle" maxlength="120" placeholder="Título (opcional)" style="margin:8px 0">'+
    '<div class="row"><button id="upPick">Elegir video…</button><span class="muted" id="upName"></span></div>'+
    '<div class="row" style="margin-top:8px"><button class="pri" id="upSend" disabled>Subir</button><span class="msg" id="upStatus"></span></div></section>';
  if(!sources.length) h+='<p class="muted">No hay videos de Conversación todavía.</p>';
  else h+=sources.map(function(s){
    var pend=(s.clips||[]).filter(function(c){return c.approved&&!c.published}).length;
    var st=s.status==='listo'?'Listo para marcar clips':s.status==='error'?'Error: '+esc(s.error||''):'Procesando: '+esc(s.status)+' '+Math.round((s.progress||0)*100)+'%';
    return '<div class="item" data-open="'+s.id+'"><div><b>'+esc(s.title||s.id)+'</b><br><small class="muted">'+st+(s.duration?(' · '+fmt(s.duration)):'')+' · '+(s.clips||[]).length+' clip(s)'+(pend?(' · '+pend+' aprobado(s) sin publicar'):'')+'</small></div><div>›</div></div>';
  }).join('');
  app.innerHTML=h;
  var pick=document.getElementById('upPick'), file=document.getElementById('upFile'), send=document.getElementById('upSend'), name=document.getElementById('upName');
  pick.onclick=function(){file.click()};
  file.onchange=function(){name.textContent=file.files[0]?file.files[0].name:'';send.disabled=!file.files[0]};
  send.onclick=function(){
    // Sube el video EN PARTES (no todo de una vez): con archivos de varios GB, un solo
    // request gigante choca con límites/timeouts del proxy delante de la app, y en celular
    // cualquier corte de red tira todo el intento. Partiendo en pedazos chicos, cada uno es
    // un request corto e independiente (con reintentos), así que un corte solo pierde el
    // pedazo actual, no el video completo.
    var f=file.files[0]; if(!f) return;
    send.disabled=true; pick.disabled=true;
    var status=document.getElementById('upStatus');
    var title=document.getElementById('upTitle').value||'';
    var CHUNK=20*1024*1024;
    var total=Math.max(1,Math.ceil(f.size/CHUNK));
    function withRetries(fn,tries){
      tries=tries||4;
      return fn().catch(function(e){
        if(tries<=1) throw e;
        return new Promise(function(r){setTimeout(r,1000)}).then(function(){return withRetries(fn,tries-1)});
      });
    }
    function fail(e){ status.textContent=''; send.disabled=false; pick.disabled=false; alert('No se pudo subir: '+e.message); }
    status.textContent='Iniciando subida…';
    api('/conversacion/upload/init',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({filename:f.name,title:title})}).then(function(r){
      var uploadId=r.uploadId, i=0;
      function nextChunk(){
        if(i>=total){
          status.textContent='Juntando las partes y empezando a procesar…';
          return api('/conversacion/upload/'+uploadId+'/finish',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({totalChunks:total})}).then(function(){showList()});
        }
        status.textContent='Subiendo parte '+(i+1)+' de '+total+'…';
        var start=i*CHUNK, blob=f.slice(start,Math.min(start+CHUNK,f.size));
        return withRetries(function(){ return api('/conversacion/upload/'+uploadId+'/chunk/'+i,{method:'PUT',body:blob}); })
          .then(function(){ i++; return nextChunk(); });
      }
      return nextChunk();
    }).catch(fail);
  };
  Array.prototype.forEach.call(app.querySelectorAll('[data-open]'),function(el){el.onclick=function(){openSource(el.getAttribute('data-open'))}});
  if(sources.some(function(s){return ['analizando','transcribiendo','renderizando'].indexOf(s.status)>=0 || (s.clips||[]).some(function(c){return c.status==='en_cola'||c.status==='renderizando'})})) poll=setInterval(showList,4000);
}

function openSource(id){
  clearInterval(poll); cur=id; markStart=null;
  app.innerHTML='<p class="msg">Cargando…</p>';
  api('/conversacion/sources/'+id).then(renderSource).catch(handleError);
}
function clipsCardHtml(d){
  var clips=d.clips||[];
  var h='<b>Clips marcados</b>';
  if(!clips.length) h+='<p class="muted">Todavía no marcas ningún clip.</p>';
  else h+=clips.map(function(c){
    var st=c.status==='listo'?'Listo':c.status==='error'?('Error: '+esc(c.error||'')):c.status==='renderizando'?'Renderizando…':c.status==='en_cola'?'En cola':'Sin renderizar';
    var stateBtns=c.status!=='listo'?'':(c.published?'<button data-cstate="'+c.id+',pendiente">Quitar de publicados</button>':c.approved?'<button data-cstate="'+c.id+',publicado">✓ Marcar publicado</button><button data-cstate="'+c.id+',pendiente">Devolver a pendientes</button>':'<button data-cstate="'+c.id+',aprobado">✓ Aprobar</button>');
    var dl=c.status==='listo'?'<a class="btn" href="/conversacion/sources/'+cur+'/clips/'+c.id+'/result?t='+encodeURIComponent(TOKEN)+'" download>⬇️ Descargar</a>':'';
    return '<div class="clip-row"><span>'+fmt(c.s)+' → '+fmt(c.e)+' ('+c.duration.toFixed(1)+'s)</span>'+(c.warning?'<span class="tag" style="background:#facc15">supera 1:20</span>':'')+'<span class="muted">'+st+'</span>'+dl+stateBtns+'<button class="dng" data-rmclip="'+c.id+'">Quitar</button></div>';
  }).join('');
  h+='<div class="row" style="margin-top:10px"><button class="pri" id="renderClips" '+(clips.length?'':'disabled')+'>Editar clips</button><span class="muted">Procesa (o vuelve a procesar) todos los clips marcados: subtítulo coloreado por persona + zoom.</span></div>';
  return h;
}
function bindClipsCard(d){
  Array.prototype.forEach.call(app.querySelectorAll('[data-rmclip]'),function(btn){btn.onclick=function(){if(!confirm('¿Quitar este clip?'))return;api('/conversacion/sources/'+cur+'/clips/'+btn.getAttribute('data-rmclip'),{method:'DELETE'}).then(function(){openSource(cur)}).catch(function(e){alert(e.message)})}});
  Array.prototype.forEach.call(app.querySelectorAll('[data-cstate]'),function(btn){btn.onclick=function(){var parts=btn.getAttribute('data-cstate').split(',');api('/conversacion/sources/'+cur+'/clips/'+parts[0]+'/state',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({state:parts[1]})}).then(function(){openSource(cur)}).catch(function(e){alert(e.message)})}});
  var rc=document.getElementById('renderClips');
  if(rc) rc.onclick=function(){
    if(!confirm('Se van a procesar (o reprocesar) todos los clips marcados. ¿Continuar?'))return;
    rc.disabled=true; rc.textContent='Procesando…';
    api('/conversacion/sources/'+cur+'/render-clips',{method:'POST'}).then(function(){openSource(cur)}).catch(function(e){alert(e.message);rc.disabled=false;rc.textContent='Editar clips'});
  };
}
// Mientras algún clip está en cola/renderizando, en vez de recargar TODA la vista
// (video, scroll, lista de frases) cada 3s como antes -algo que se sentía como un
// F5 constante-, solo se vuelve a pedir la fuente y se reemplaza nada más que la
// tarjeta de "Clips marcados", dejando el video y el resto intactos.
function pollClipsOnly(d){
  clearInterval(poll);
  poll=setInterval(function(){
    api('/conversacion/sources/'+cur).then(function(n){
      var card=document.getElementById('clipsCard');
      if(!card) return; // ya no estamos viendo esta fuente
      card.innerHTML=clipsCardHtml(n);
      bindClipsCard(n);
      if(!(n.clips||[]).some(function(c){return c.status==='en_cola'||c.status==='renderizando'})) clearInterval(poll);
    }).catch(function(){/* un fallo puntual de red no debe tirar abajo la vista */});
  },3000);
}
function renderSource(d){
  var busy=['analizando','transcribiendo','renderizando'].indexOf(d.status)>=0;
  var h='<div class="row" style="margin-bottom:10px"><button id="back">← Videos</button><b>'+esc(d.title||cur)+'</b></div>';
  if(busy){
    h+='<p class="msg">Procesando el video limpio: '+esc(d.status)+' '+Math.round((d.progress||0)*100)+'%…</p><div class="progress"><i style="width:'+Math.max(4,(d.progress||0)*100)+'%"></i></div>';
    app.innerHTML=h; document.getElementById('back').onclick=showList;
    poll=setInterval(function(){api('/conversacion/sources/'+cur).then(function(n){if(n.status!=='analizando'&&n.status!=='transcribiendo'&&n.status!=='renderizando'){clearInterval(poll);renderSource(n)}else renderSource(n)}).catch(handleError)},3000);
    return;
  }
  if(d.status==='error'){ h+='<p class="msg">No se pudo procesar: '+esc(d.error||'')+'</p>'; app.innerHTML=h; document.getElementById('back').onclick=showList; return; }
  var colors=d.speakerColors||{a:'#ffffff',b:'#ffe066'};
  h+='<video class="player" id="player" controls playsinline src="/conversacion/sources/'+cur+'/clean?t='+encodeURIComponent(TOKEN)+'"></video>';
  h+='<div class="row" style="margin-top:8px"><button id="markStart">Inicio</button><button id="markEnd">Fin</button><span class="muted" id="markInfo">'+(markStart!=null?('Inicio marcado en '+fmt(markStart)+'. Ahora marca el Fin.'):'Reproduce el video y marca el Inicio y el Fin de cada clip.')+'</span></div>';
  h+='<div class="row" style="margin-top:10px"><button id="swapColors">Intercambiar colores</button><span class="muted">A = <span class="tag" style="background:'+colors.a+'">persona 1</span> · B = <span class="tag" style="background:'+colors.b+'">persona 2</span></span></div>';
  h+='<div class="card" id="clipsCard">'+clipsCardHtml(d)+'</div>';
  h+='<div class="card"><b>Quién habla</b><p class="muted">Toca una frase para cambiar a quién pertenece (persona 1 → persona 2 → sin subtítulo → persona 1…). Útil para corregir y para marcar los tramos donde se pisan, que quedan sin subtítulo.</p><div class="phrase-list" id="phraseList">'+
    (d.phrases||[]).map(function(p){
      var label=p.speaker==='a'?'1':p.speaker==='b'?'2':'—';
      var bg=p.speaker==='a'?colors.a:p.speaker==='b'?colors.b:'#444';
      return '<div class="phrase-row" data-phrase="'+p.i+'"><span class="tag" style="background:'+bg+'">'+label+'</span><span class="muted">'+fmt(p.start)+'</span><span>'+esc(p.text)+'</span></div>';
    }).join('')+'</div></div>';
  app.innerHTML=h;
  document.getElementById('back').onclick=showList;
  var player=document.getElementById('player');
  document.getElementById('markStart').onclick=function(){markStart=player.currentTime;document.getElementById('markInfo').textContent='Inicio marcado en '+fmt(markStart)+'. Ahora marca el Fin.'};
  document.getElementById('markEnd').onclick=function(){
    if(markStart==null){alert('Primero marca el Inicio.');return}
    var e=player.currentTime, s=markStart; markStart=null;
    if(e<=s){alert('El Fin debe ser después del Inicio.');return}
    api('/conversacion/sources/'+cur+'/clips',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({s:s,e:e})}).then(function(){openSource(cur)}).catch(function(err){alert(err.message)});
  };
  document.getElementById('swapColors').onclick=function(){api('/conversacion/sources/'+cur+'/swap-colors',{method:'POST'}).then(function(){openSource(cur)}).catch(function(e){alert(e.message)})};
  bindClipsCard(d);
  Array.prototype.forEach.call(app.querySelectorAll('[data-phrase]'),function(row){
    row.onclick=function(){
      var i=Number(row.getAttribute('data-phrase'));
      var p=(d.phrases||[]).find(function(x){return x.i===i});
      var next=p.speaker==='a'?'b':p.speaker==='b'?null:'a';
      api('/conversacion/sources/'+cur+'/phrases/'+i+'/speaker',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({speaker:next})}).then(function(){openSource(cur)}).catch(function(e){alert(e.message)});
    };
  });
  if((d.clips||[]).some(function(c){return c.status==='en_cola'||c.status==='renderizando'})) pollClipsOnly(d);
}
document.getElementById('refresh').onclick=showList;
showList();
</script></body></html>`;
