const $=id=>document.getElementById(id),api=window.cutApp,v=$('video');
const surface=document.querySelector('.screen');
let meta=null,busy=false,proxy=false,session=null,paused=true,position=0,serial=0;
let held,holdTimer,layoutFrame,hideSurface=false;
const marks={},actions=[];
let running=false,atEnd=false;
function fmt(t){t=Math.max(0,t||0);const ms=Math.round(t*1000);return `${String(Math.floor(ms/3600000)).padStart(2,'0')}:${String(Math.floor(ms/60000)%60).padStart(2,'0')}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}.${String(ms%1000).padStart(3,'0')}`;}
function parse(s){if(/^\d+(\.\d+)?$/.test(s.trim()))return Number(s);const m=s.trim().match(/^(\d+):([0-5]\d):([0-5]\d(?:\.\d{1,3})?)$/);if(!m)throw new Error('请输入 时:分:秒.毫秒（如 00:01:23.500），或秒数。');return +m[1]*3600 + +m[2]*60 + +m[3];}
function status(text,error=false){$('status').textContent=text;$('status').parentElement.classList.toggle('error',error);}
async function call(task){const result=await task;if(!result.ok)throw new Error(result.error);return result.value;}

function lock(value){
  busy=value;
  for(const id of ['open','openEmpty','start','end','setStart','setEnd','export','retry','external','prevKey','nextKey','play','seek']){
    $(id).disabled=value||(!meta&&!['open','openEmpty'].includes(id));
  }
  $('proxy').disabled=value||!meta||proxy;
  $('cancel').hidden=!value;
  $('progress').hidden=!value;
  if(value){$('progress').removeAttribute('value');$('reveal').hidden=true;}
}
async function operation(fn){
  if(busy)return;
  stopHold();
  lock(true);
  try{await drain();await fn();}
  catch(e){status(e.message,true);}
  finally{lock(false);}
}

// Await the acknowledged state of each transport operation. Keep every tap,
// but replace any unstarted slider seek with the most recent drag position.
let finished=Promise.resolve();
function enqueue(fn,drag=false){
  if(!meta||busy)return;
  if(drag&&actions.at(-1)?.drag)actions.pop();
  actions.push({fn,drag});
  if(!running)finished=runActions();
}
function drain(){return finished;}
async function runActions(){
  running=true;
  try{
    while(actions.length)await actions.shift().fn();
  }catch(e){
    actions.length=0;
    stopHold();
    showPosition(position);
    status(e.message,true);
  }finally{running=false;}
}
function command(message){return call(api.playerCommand({...message,session}));}
function showPosition(t){
  position=Math.max(0,Math.min(meta.duration,t));
  if(actions.some(action=>action.drag))return;
  $('seek').value=position;
  $('clock').textContent=fmt(position);
  $('seek').setAttribute('aria-valuetext',fmt(position));
}
function showPause(value){
  paused=value;
  $('play').textContent=value?'▶':'Ⅱ';
  $('play').setAttribute('aria-label',value?'播放':'暂停');
}
function applyState(state){
  if(state.id<serial)return;
  serial=state.id;
  atEnd=state.eof;
  showPause(state.paused);
  showPosition(state.time);
  const mode=state.hwdec==='no'?'软件解码':state.hwdec?'硬件解码 · '+state.hwdec.toUpperCase():'';
  const drops=Number.isInteger(state.outputDrops)&&Number.isInteger(state.decoderDrops)
    ? '丢帧 '+(state.outputDrops+state.decoderDrops) : '';
  $('decoder').textContent=[mode,drops].filter(Boolean).join(' · ');
  $('decoder').title=drops?`视频输出丢帧 ${state.outputDrops}，解码器丢帧 ${state.decoderDrops}`:'';
}
async function pausePlayback(){
  if(!session){v.pause();return;}
  if(!paused)applyState(await command({op:'pause',value:true}));
}
async function seekPlayback(time,key=false){
  if(session){
    const state=await command({op:'seek',time});
    applyState(state);
    if(key&&Math.abs(state.time-time)>0.001)throw new Error('未能精确定位关键帧，已显示播放器实际位置。');
    if(key)showPosition(time);
  }else{
    v.pause();
    if(v.readyState>0)v.currentTime=time;
    showPosition(time);
  }
}
function fallback(message){
  session=null;
  actions.length=0;
  stopHold();
  showPause(true);
  $('decoder').textContent='';
  $('retry').hidden=false;
  status(message+'。可重试内嵌播放或生成兼容预览。',true);
}
api.onPlayer(event=>{
  if(!session||session!==event.session)return;
  if(event.type==='state'&&!running&&!(event.restarted&&event.id===serial))applyState(event);
  if(event.type==='error')fallback(event.message);
});

async function playerBounds(){
  if(!session)return;
  const r=surface.getBoundingClientRect(),d=window.devicePixelRatio;
  const x=Math.round(r.left*d),y=Math.round(r.top*d);
  await command({op:'bounds',x,y,width:Math.round(r.right*d)-x,height:Math.round(r.bottom*d)-y,
    visible:!hideSurface&&!document.hidden&&r.bottom>0&&r.top<innerHeight&&r.width>0&&r.height>0});
}
function scheduleLayout(){
  cancelAnimationFrame(layoutFrame);
  layoutFrame=requestAnimationFrame(()=>playerBounds().catch(e=>status(e.message,true)));
}
new ResizeObserver(scheduleLayout).observe(surface);
window.addEventListener('resize',scheduleLayout);
window.addEventListener('scroll',scheduleLayout);
document.addEventListener('visibilitychange',scheduleLayout);
function watchDpi(){
  matchMedia('(resolution: '+devicePixelRatio+'dppx)').addEventListener('change',()=>{
    scheduleLayout();
    watchDpi();
  },{once:true});
}
watchDpi();

function setBoundary(id,time){
  marks[id]=time;
  $(id).value=fmt(time);
}
function boundary(id){return marks[id]??parse($(id).value);}
function selected(){
  const range=$('range');
  range.hidden=true;
  try{
    const a=boundary('start'),b=boundary('end');
    if(!meta||a<0||b<=a||b>meta.duration+0.001){
      $('selection').textContent='请调整裁切范围';
      return;
    }
    range.style.left=100*a/meta.duration+'%';
    range.style.right=Math.max(0,100*(1-b/meta.duration))+'%';
    range.hidden=false;
    $('selection').textContent='选取 '+fmt(b-a);
  }catch{$('selection').textContent='时间格式无效';}
}
function mark(id){
  enqueue(async()=>{
    // Paused keyframe jumps already hold the original unrounded packet PTS.
    // During playback sample mpv now instead of reusing the last UI refresh.
    if(session&&!paused)applyState(await command({op:'position'}));
    if(!session&&!v.paused)showPosition(v.currentTime);
    setBoundary(id,position);
    selected();
  });
}
for(const id of ['start','end']){
  $(id).oninput=()=>{delete marks[id];selected();};
}
$('setStart').onclick=()=>mark('start');
$('setEnd').onclick=()=>mark('end');

function describe(data){
  const video=data.video;
  const [num,den]=video.avg_frame_rate.split('/').map(Number);
  const fps=den&&num?(num/den).toFixed(2)+' FPS':'';
  const bits=Number(video.bits_per_raw_sample)||Number(data.pixelFormat?.match(/p(10|12|16)/)?.[1])||8;
  const chroma=data.pixelFormat?.match(/(?:yuvj?|yuva)(420|422|444)/)?.[1];
  return [data.codec.toUpperCase()+' '+bits+'-bit',chroma?.split('').join(':'),data.width+' × '+data.height,fps,
    (data.bitrate/1e6).toFixed(1)+' Mbps',(data.size/1e9).toFixed(2)+' GB'].filter(Boolean).join(' · ');
}
async function startPlayer(at=0){
  try{
    const player=await call(api.playerStart());
    if(!player){v.src=meta.url;return;}
    session=player.session;
    serial=0;
    applyState(player.state);
    if(at>0)await seekPlayback(at);
    await playerBounds();
    $('retry').hidden=true;
    status('原片已就绪。按 I 设置起点，按 O 设置终点。');
  }catch(e){
    if(session)await command({op:'stop'}).catch(()=>{});
    fallback(e.message);
    v.src=meta.url;
  }
}
function unloadVideo(){
  v.pause();
  v.removeAttribute('src');
  v.load();
}
function open(){
  operation(async()=>{
    status('正在读取视频信息…');
    const data=await call(api.open());
    if(!data){status('已取消打开');return;}
    meta=data;
    proxy=false;
    session=null;
    unloadVideo();
    $('previewTag').hidden=$('retry').hidden=true;
    $('decoder').textContent='';
    v.classList.add('active');
    $('empty').hidden=true;
    $('filename').textContent=data.name;
    $('metadata').textContent=describe(data);
    $('duration').textContent=fmt(data.duration);
    $('seek').max=data.duration;
    showPosition(0);
    showPause(true);
    setBoundary('start',0);
    setBoundary('end',data.duration);
    selected();
    status('正在打开原片…');
    await startPlayer();
  });
}
$('open').onclick=open;
$('openEmpty').onclick=open;
$('retry').onclick=()=>operation(async()=>{
  unloadVideo();
  await startPlayer(position);
});

function play(){
  enqueue(async()=>{
    if(session){
      if(atEnd&&paused)await seekPlayback(0);
      applyState(await command({op:'pause',value:!paused}));
    }
    else if(v.paused)await v.play();
    else v.pause();
  });
}
$('play').onclick=play;
v.onplay=()=>{if(!session)showPause(false);};
v.onpause=()=>{if(!session)showPause(true);};
v.ontimeupdate=()=>{if(meta&&!session&&!running&&v.readyState)showPosition(v.currentTime);};
v.onloadedmetadata=()=>{if(!session&&v.currentTime===0)v.currentTime=Math.min(position,v.duration);};
v.oncanplay=()=>{if(!session&&!proxy&&$('retry').hidden)status('视频已打开。设置起点与终点后即可裁切。');};
v.onerror=()=>{
  if(!session&&v.hasAttribute('src')&&$('retry').hidden)
    status(proxy?'兼容预览无法播放，请重新生成。':'当前编码无法直接播放，可使用本地播放器或生成兼容预览。',true);
};
$('seek').oninput=()=>{
  const time=Number($('seek').value);
  stopHold();
  $('clock').textContent=fmt(time);
  enqueue(()=>seekPlayback(time),true);
};

$('proxy').onclick=()=>operation(async()=>{
  await pausePlayback();
  status('正在生成兼容预览。高码率或长视频可能需要较长时间，可随时取消。');
  const url=await call(api.proxy());
  if(session)await command({op:'stop'});
  session=null;
  proxy=true;
  $('retry').hidden=true;
  $('decoder').textContent='';
  v.src=url;
  $('previewTag').hidden=false;
  status('兼容预览已就绪。预览可能不准确呈现 HDR / Log 色彩，导出使用原始视频。');
});
$('export').onclick=()=>operation(async()=>{
  await pausePlayback();
  status('正在查找关键帧…');
  const start=boundary('start'),end=boundary('end');
  const p=await call(api.plan(start,end));
  $('planned').textContent=`起点  ${fmt(p.start)}\n终点  ${fmt(p.end)}\n时长  ${fmt(p.end-p.start)}\n比所选范围多保留 ${Math.max(0,start-p.start+p.end-end).toFixed(3)} 秒`;
  hideSurface=true;
  try{
    await playerBounds();
    $('confirm').showModal();
  }catch(e){hideSurface=false;scheduleLayout();throw e;}
  status('请确认实际裁切范围。');
});
$('confirm').addEventListener('close',()=>{hideSurface=false;scheduleLayout();});
$('back').onclick=()=>$('confirm').close();
$('save').onclick=()=>{
  $('confirm').close();
  operation(async()=>{
    status('正在保存无损片段…');
    const name=await call(api.export());
    if(name){status('已保存：'+name);$('reveal').hidden=false;}
    else status('已取消保存');
  });
};
$('cancel').onclick=()=>{api.cancel();status('正在取消…');};
$('reveal').onclick=()=>call(api.reveal()).catch(e=>status(e.message,true));
api.onProgress(p=>{$('progress').value=p.percent;status(p.stage+' · '+Math.floor(p.percent)+'%');});
document.addEventListener('keydown',e=>{
  if($('confirm').open||busy||e.repeat||e.altKey||e.ctrlKey||e.metaKey)return;
  if(e.code==='Escape'&&document.fullscreenElement){document.exitFullscreen();return;}
  if(e.target.matches('input:not([type=range])'))return;
  if(e.code==='Space'){e.preventDefault();play();}
  if(e.code==='KeyI')mark('start');
  if(e.code==='KeyO')mark('end');
});
$('external').onclick=()=>operation(async()=>{
  await pausePlayback();
  await call(api.external());
  status('已调用系统默认播放器播放原片。外部播放进度不会同步，请在轻剪中设置裁切时间。');
});
$('fullscreen').onclick=async()=>{
  try{
    if(document.fullscreenElement)await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  }catch(e){status('无法切换全屏：'+e.message,true);}
};
document.addEventListener('fullscreenchange',()=>{
  const full=!!document.fullscreenElement;
  document.body.classList.toggle('fullscreen',full);
  $('fullscreen').textContent=full?'退出全屏':'全屏';
  $('fullscreen').setAttribute('aria-pressed',String(full));
  scheduleLayout();
});

function stopHold(){held=null;clearTimeout(holdTimer);}
function jump(direction,token,repeat=false){
  enqueue(async()=>{
    if(repeat&&held!==token)return;
    await pausePlayback();
    const next=await call(api.keyframe(position,direction));
    if(repeat&&held!==token)return;
    if(next===null){status(direction<0?'已到首个关键帧':'已到最后一个关键帧');return;}
    await seekPlayback(next,true);
    status('已定位关键帧 '+fmt(next));
    if(token&&held===token)holdTimer=setTimeout(()=>jump(direction,token,true),repeat?120:350);
  });
}
for(const [id,direction] of [['prevKey',-1],['nextKey',1]]){
  const button=$(id);
  button.onpointerdown=e=>{
    if(e.button!==0||busy||!meta)return;
    e.preventDefault();
    stopHold();
    held={};
    button.setPointerCapture(e.pointerId);
    jump(direction,held);
  };
  button.onpointerup=button.onpointercancel=button.onlostpointercapture=stopHold;
  button.onclick=e=>{if(e.detail===0)jump(direction);};
}
window.addEventListener('blur',stopHold);
document.addEventListener('visibilitychange',stopHold);
