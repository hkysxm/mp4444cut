const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const os=require('node:os');
const {Engine}=require('../engine');
const {NativePlayer}=require('../native-player');
const exe=path.join(__dirname,'../vendor/mpv/QingCut.Player.exe');

test('Windows embedded libmpv decodes HEVC and synchronizes exact seek and pause',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'qingcut-mpv-test-'));
 let player;
 const events=[];
 try{
  const file=path.join(dir,'中文 HEVC 样片.mp4');
  await new Engine().run('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=30','-t','6','-c:v','libx265','-x265-params','pools=2:log-level=error','-g','60',file]);
  player=new NativePlayer(exe,Buffer.alloc(8),e=>events.push(e));
  await player.ready;
  const bounds=await player.command({op:'bounds',x:0,y:0,width:640,height:360,visible:true});
  assert.equal(bounds.visible,true);
  const first=await player.command({op:'load',file});
  assert.ok(first.time<0.1&&first.paused&&first.restarted);
  const state=await player.command({op:'seek',time:2});
  assert.ok(state.restarted&&Math.abs(state.time-2)<0.001);
  assert.equal(state.paused,true);
  await player.command({op:'pause',value:false});
  const deadline=Date.now()+15000;
  while(!events.some(e=>e.type==='state'&&e.time>2.3&&!e.paused)){
    if(Date.now()>deadline)assert.fail('Playback did not advance');
    await new Promise(r=>setTimeout(r,50));
  }
  const paused=await player.command({op:'pause',value:true});
  assert.ok(paused.paused&&paused.time>2.3);
  for(const time of [4,2,0,2,4]){
    const result=await player.command({op:'seek',time});
    assert.ok(result.restarted&&result.paused&&Math.abs(result.time-time)<0.001,JSON.stringify(result));
  }
  assert.equal(await player.stop(),0);
 }finally{await player?.stop();await fs.rm(dir,{recursive:true,force:true});}
});

test('native startup failure rejects pending work and stop is idempotent',async()=>{
 const player=new NativePlayer(path.join(os.tmpdir(),'missing-qingcut-exe-'+process.pid),Buffer.alloc(8),()=>{});
 await assert.rejects(player.ready,/ENOENT/);
 await Promise.all([player.stop(),player.stop()]);
 await assert.rejects(player.command({op:'pause',value:true}),/未运行/);
 assert.equal(player.requests.size,0);
});

for(const [size,noise,crf] of [['1280x720',20,11],['3840x2160',14,18]])
test(`Windows native playback and keyframe seek on high bitrate ${size} 59.94 fps HEVC 4:2:2 10-bit`,
 {skip:process.platform!=='win32',timeout:size==='3840x2160'?300000:120000},async()=>{
  const engine=new Engine(),dir=await fs.mkdtemp(path.join(os.tmpdir(),'qingcut-422-'));
  const file=path.join(dir,'高码率.mp4');
  let player;
  try{
   await engine.run('ffmpeg',['-v','error','-f','lavfi','-i',
    `testsrc2=size=${size}:rate=60000/1001,format=yuv422p10le,noise=all_seed=42:alls=${noise}:allf=t`,
    '-frames:v','120','-c:v','libx265','-pix_fmt','yuv422p10le','-preset','ultrafast','-crf',String(crf),
    '-x265-params','pools=2:log-level=error:open-gop=0:scenecut=0','-g','30','-keyint_min','30',
    '-force_key_frames','expr:eq(mod(n,30),0)','-forced-idr','1','-r','60000/1001','-fps_mode','cfr',
    '-video_track_timescale','60000','-tag:v','hvc1',file]);
   const meta=await engine.probe(file);
   assert.equal(meta.width+'x'+meta.height,size);
   assert.equal(meta.pixelFormat,'yuv422p10le');
   assert.ok(meta.bitrate>100e6);
   const lookup=performance.now();
   const next=await engine.adjacentKey(file,0,1,meta);
   const lookupMs=Math.round(performance.now()-lookup);
   console.log('HEVC 422 timeline',meta.origin,meta.video.time_base,meta.video.avg_frame_rate,next);
   assert.ok(Math.abs(next-0.5005)<1e-7,'Expected first adjacent key at 0.5005, found '+next);
   const events=[];
   const open=performance.now();
   player=new NativePlayer(exe,Buffer.alloc(8),e=>events.push(e));
   await player.ready;
   await player.command({op:'bounds',x:0,y:0,width:640,height:360,visible:true});
   const first=await player.command({op:'load',file,origin:meta.origin});
   const openMs=Math.round(performance.now()-open);
   assert.ok(first.paused&&first.restarted&&Math.abs(first.time)<0.001);
   const seekStart=performance.now();
   const seek=await player.command({op:'seek',time:next});
   const seekMs=Math.round(performance.now()-seekStart);
   assert.ok(seek.paused&&seek.restarted&&Math.abs(seek.time-next)<0.001,JSON.stringify(seek));
   console.log('HEVC 422 ready',JSON.stringify({size,bps:meta.bitrate,openMs,lookupMs,seekMs,seek}));
   const start=Date.now();
   await player.command({op:'pause',value:false});
   while(!events.some(e=>e.type==='state'&&!e.paused&&e.time>1.25)){
    if(Date.now()-start>15000)assert.fail('HEVC playback did not advance: '+JSON.stringify(events.slice(-5)));
    await new Promise(r=>setTimeout(r,30));
   }
   const paused=await player.command({op:'pause',value:true});
   const wallMs=Date.now()-start;
   console.log('HEVC 422 sample',JSON.stringify({size,bps:meta.bitrate,hwdec:paused.hwdec,openMs,lookupMs,seekMs,
     mediaMs:Math.round((paused.time-next)*1000),wallMs,outputDrops:paused.outputDrops,decoderDrops:paused.decoderDrops}));
   assert.ok(paused.paused&&paused.time>1.25);
   assert.ok(Number.isInteger(paused.outputDrops)&&Number.isInteger(paused.decoderDrops));
   const end=await engine.adjacentKey(file,1.1,1,meta);
   assert.ok(Math.abs(end-1.5015)<1e-7);
   const out=path.join(dir,'提取.mp4');
   await engine.cut(file,out,await engine.plan(file,next,end,meta));
   const hashes=async src=>JSON.parse(await engine.run('ffprobe',['-v','error','-select_streams','V:0',
     '-show_data_hash','sha256','-show_entries','packet=data_hash','-of','json',src])).packets.map(p=>p.data_hash);
   const source=await hashes(file);
   assert.ok(source.length===120&&source.every(hash=>hash.startsWith('SHA256:')));
   assert.deepEqual(await hashes(out),source.slice(30,90));
  }finally{await player?.stop();engine.stop();await fs.rm(dir,{recursive:true,force:true});}
 });

test('Windows mpv output changes to the selected HEVC frame with VFR and offset audio',
 {skip:process.platform!=='win32',timeout:90000},async()=>{
  const engine=new Engine(),dir=await fs.mkdtemp(path.join(os.tmpdir(),'qingcut-colours-'));
  const file=path.join(dir,'色卡.mp4');
  let player;
  try{
    await engine.run('ffmpeg',['-v','error','-f','lavfi','-i',
      "color=c=red:s=320x180:r=30:d=4,drawbox=c=lime:t=fill:enable='between(n,30,59)',drawbox=c=blue:t=fill:enable='gte(n,60)'",
      '-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=4',
      '-vf',"select='lt(n,60)+gte(n,60)*not(mod(n,2))'",'-fps_mode','vfr',
      '-c:v','libx265','-pix_fmt','yuv420p10le','-x265-params','pools=2:log-level=error:open-gop=0:scenecut=0',
      '-g','30','-c:a','aac','-output_ts_offset','7',file]);
    const meta=await engine.probe(file);
    assert.notEqual(meta.video.avg_frame_rate,meta.video.r_frame_rate);
    assert.ok(meta.origin>6&&meta.origin<=7);
    const red=Number(meta.video.start_time)-meta.origin;
    const green=await engine.adjacentKey(file,red,1,meta);
    const blue=await engine.adjacentKey(file,green,1,meta);
    assert.ok(Math.abs(green-red-1)<0.000001&&Math.abs(blue-red-2)<0.000001);
    assert.equal(await engine.adjacentKey(file,blue,1,meta),null);
    player=new NativePlayer(exe,Buffer.alloc(8),()=>{});
    await player.ready;
    await player.command({op:'bounds',x:0,y:0,width:480,height:270,visible:true});
    await player.command({op:'load',file,origin:meta.origin});
    for(const [index,time] of [green,blue,red,blue].entries()){
      const state=await player.command({op:'seek',time});
      assert.ok(state.paused&&state.restarted&&Math.abs(state.time-time)<0.001,JSON.stringify(state));
      const frame=path.join(dir,'预览-'+index+'.png');
      await player.command({op:'capture',file:frame});
      const rgb=require('node:child_process').execFileSync('ffmpeg',['-v','error','-i',frame,
        '-vf','crop=iw/2:ih/2,scale=1:1','-pix_fmt','rgb24','-f','rawvideo','pipe:1']);
      const channel=[1,2,0,2][index];
      console.log('HEVC window frame',time,state.time,Array.from(rgb));
      assert.equal(rgb.length,3);
      assert.ok(rgb.every((v,i)=>i===channel?v>175:v<85),'Wrong frame or blank output');
    }
  }finally{await player?.stop();engine.stop();await fs.rm(dir,{recursive:true,force:true});}
 });
