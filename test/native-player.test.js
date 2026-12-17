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
