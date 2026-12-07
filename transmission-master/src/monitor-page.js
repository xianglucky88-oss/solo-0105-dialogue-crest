// Self-contained same-frame A/B monitor written next to master.wav/received.wav.
export function comparatorHtml({ rate = 16000, frames = 0 } = {}) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>实发 / 实收 同帧切听</title>
<style>
body{margin:0;background:#111018;color:#f2edff;font:15px/1.6 system-ui,sans-serif;padding:24px}
main{max-width:980px;margin:auto;display:grid;gap:18px}
.card{background:#1b1826;border:1px solid #342d46;border-radius:14px;padding:18px}
audio{width:100%;margin:8px 0}
.controls{display:grid;grid-template-columns:auto 1fr auto;gap:12px;align-items:center}
button{background:#4a351c;color:#ffe0ad;border:1px solid #e5b877;border-radius:9px;padding:10px 16px;font:inherit;cursor:pointer}
input[type=range]{width:100%;accent-color:#e5b877}
.frame{font-variant-numeric:tabular-nums;color:#e5b877;min-width:190px;text-align:right}
p{color:#b7accf;margin:8px 0 0}
</style>
</head>
<body>
<main>
  <section class="card">
    <h1 style="margin:0 0 8px;font-size:22px">同帧切听：实发 master.wav / 实收 received.wav</h1>
    <p>两条流使用同一采样率与帧号；切换时定位到当前帧。实收流已对识别出的 +P、−P 引导对静音。</p>
    <audio id="master" src="master.wav" controls preload="auto"></audio>
    <audio id="received" src="received.wav" controls preload="auto"></audio>
    <div class="controls">
      <button id="a">听实发</button>
      <input id="frame" type="range" min="0" max="1" step="1" value="0">
      <div id="readout" class="frame">帧 0</div>
      <button id="b">听实收</button>
    </div>
  </section>
</main>
<script>
const master=document.getElementById('master'), received=document.getElementById('received'), slider=document.getElementById('frame'), readout=document.getElementById('readout');
let rate=${Number.isInteger(rate) ? rate : 16000}, frames=${Number.isInteger(frames) && frames > 0 ? frames : 1}, active='master';
function probe(el){ if(el.duration && Number.isFinite(el.duration)){ frames=Math.max(1,Math.round(el.duration*rate)); slider.max=String(frames-1);} }
master.addEventListener('loadedmetadata',()=>{probe(master); sync();});
received.addEventListener('loadedmetadata',()=>{probe(received); sync();});
function frameOf(el){return Math.max(0,Math.min(frames-1,Math.round((el.currentTime||0)*rate)));}
function render(f){slider.value=String(f);readout.textContent='帧 '+f+' / '+frames+' · '+(f/rate).toFixed(4)+' s';}
function sync(){const f=frameOf(active==='master'?master:received);render(f);return f;}
function seek(f){const t=f/rate; if(Math.abs(master.currentTime-t)>1/rate)master.currentTime=t; if(Math.abs(received.currentTime-t)>1/rate)received.currentTime=t; render(f);}
slider.addEventListener('input',()=>seek(Number(slider.value)));
for(const [el,kind] of [[master,'master'],[received,'received']]) el.addEventListener('timeupdate',()=>{if(active===kind)render(frameOf(el));});
async function switchTo(kind){const old=active==='master'?master:received,next=kind==='master'?master:received;const f=frameOf(old);old.pause();seek(f);active=kind;try{await next.play();}catch(e){}}
document.getElementById('a').addEventListener('click',()=>switchTo('master'));
document.getElementById('b').addEventListener('click',()=>switchTo('received'));
window.addEventListener('keydown',e=>{if(e.key==='a')switchTo('master');if(e.key==='b')switchTo('received');});
</script>
</body>
</html>`;
}
