const {test,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');const path=require('node:path');
const {Engine}=require('../engine');
const engine=new Engine();let dir;
async function setup(){if(!dir)dir=await fs.mkdtemp(path.join(os.tmpdir(),'qingcut-test-'));}
after(async()=>{engine.stop();if(dir)await fs.rm(dir,{recursive:true,force:true});});
async function sample(name,codec,pix,tag){await setup();const file=path.join(dir,name+'.mp4');await engine.run('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=30','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-f','lavfi','-i','sine=frequency=880:sample_rate=48000','-t','8','-map','0:v','-map','1:a','-map','2:a','-c:v',codec,'-pix_fmt',pix,'-g','60',...(codec==='libx265'?['-x265-params','pools=2:log-level=error:open-gop=0']:['-sc_threshold','0']),'-c:a','aac',...(tag?['-tag:v',tag]:[]),file]);return file;}
async function hashes(file){return JSON.parse(await engine.run('ffprobe',['-v','error','-show_packets','-show_data_hash','sha256','-show_entries','packet=stream_index,data_hash','-of','json',file])).packets;}
for(const [name,codec,pix,tag] of [['h264','libx264','yuv420p'],['hevc8-hev1','libx265','yuv420p','hev1'],['hevc10-hvc1','libx265','yuv420p10le','hvc1'],['hevc422-10','libx265','yuv422p10le','hvc1']])test(`${name}: keyframe cut preserves every compressed packet and all audio tracks`,async()=>{
 const file=await sample(name,codec,pix,tag),meta=await engine.probe(file);const plan=await engine.plan(file,2.7,5.1,meta);assert.ok(Math.abs(plan.start-2)<0.01);assert.ok(Math.abs(plan.end-6)<0.01);
 assert.equal(await engine.adjacentKey(file,2,1,meta),4);
 assert.equal(await engine.adjacentKey(file,2,-1,meta),0);
 assert.equal(await engine.adjacentKey(file,2.7,-1,meta),2);
 assert.equal(await engine.adjacentKey(file,0,-1,meta),null);
 assert.equal(await engine.adjacentKey(file,6,1,meta),null);
 await assert.rejects(engine.adjacentKey(file,NaN,1,meta),/无效/);
 const output=path.join(dir,name+'-cut.mp4');await engine.cut(file,output,plan);const cut=await engine.probe(output);assert.equal(cut.codec,meta.codec);assert.equal(cut.pixelFormat,meta.pixelFormat);assert.equal(cut.streams.filter(s=>s.codec_type==='audio').length,2);
 const originals=new Set((await hashes(file)).map(p=>p.stream_index+':'+p.data_hash)),packets=await hashes(output);assert.ok(packets.length>100);for(const p of packets)assert.ok(originals.has(p.stream_index+':'+p.data_hash),'compressed packet changed');
 await engine.run('ffmpeg',['-v','error','-xerror','-i',output,'-f','null','-']);
 const before=await fs.readFile(output);await assert.rejects(engine.cut(file,output,plan),/EEXIST/);assert.deepEqual(await fs.readFile(output),before);
 await assert.rejects(engine.plan(file,5,2,meta),/有效/);
 if(codec==='libx265'){const preview=path.join(dir,'preview.mp4');await engine.proxy(file,preview);const m=await engine.probe(preview);assert.equal(m.codec,'h264');assert.equal(m.pixelFormat,'yuv420p');assert.ok(Math.abs(m.duration-meta.duration)<0.2);await engine.run('ffmpeg',['-v','error','-xerror','-i',preview,'-f','null','-']);}
});
test('cancellation cleans partial files and never changes source',async()=>{const file=await sample('cancel','libx264','yuv420p');const controller=new AbortController();controller.abort();const out=path.join(dir,'cancel-out.mp4');await assert.rejects(engine.cut(file,out,{start:0,end:5},{signal:controller.signal}));await assert.rejects(fs.stat(out));assert.ok(!(await fs.readdir(dir)).some(n=>n.startsWith('.qingcut')));});

test('nonzero MOV origin and reordered B-frames: the end GOP is excluded and marks keep their precision',async()=>{
 await setup();
 const file=path.join(dir,'offset.mov'),out=path.join(dir,'aligned.mp4');
 await engine.run('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=30000/1001','-t','8',
  '-c:v','libx264','-g','50','-bf','3','-sc_threshold','0','-output_ts_offset','7',file]);
 const meta=await engine.probe(file);
 assert.ok(Math.abs(meta.origin-7)<0.001);
 let reads=0;
 const indexed=new Engine();
 const run=indexed.run.bind(indexed);
 indexed.run=(...args)=>{reads++;return run(...args);};
 const start=await indexed.adjacentKey(file,0,1,meta);
 const middle=await indexed.adjacentKey(file,start,1,meta);
 const end=await indexed.adjacentKey(file,middle,1,meta);
 assert.equal(reads,1);
 assert.ok(Math.abs(start-50*1001/30000)<1e-7);
 assert.ok(Math.abs(end-150*1001/30000)<1e-7);
 assert.equal(await indexed.adjacentKey(file,middle,-1,meta),start);
 const plan=await indexed.plan(file,start,end,meta);
 assert.equal(plan.start,start);
 assert.equal(plan.end,end);
 await engine.cut(file,out,plan);
 assert.deepEqual(await hashes(out),(await hashes(file)).slice(50,150));
});

test('variable frame rate, sub-millisecond key boundaries and cache invalidation',async()=>{
 await setup();
 const file=path.join(dir,'variable.mp4');
 await engine.run('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=60:duration=12',
  '-vf',"select='lt(t,3)+gte(t,3)*not(mod(n,2))'",'-fps_mode','vfr','-c:v','libx264','-g','60','-sc_threshold','0',file]);
 const meta=await engine.probe(file);
 assert.notEqual(meta.video.r_frame_rate,meta.video.avg_frame_rate);
 let t=0;
 for(const expected of [1,2,3,5,7,9,11,null]){
   t=await engine.adjacentKey(file,t,1,meta);
   assert.equal(t,expected);
 }
 assert.equal(await engine.adjacentKey(file,5.0003,-1,meta),5);
 assert.equal(await engine.adjacentKey(file,meta.duration,-1,meta),11);
 assert.equal(await engine.adjacentKey(file,0,-1,meta),null);
 const controller=new AbortController();
 controller.abort();
 await assert.rejects(engine.adjacentKey(file,2,1,meta,controller.signal),{name:'AbortError'});
});

test('high bitrate lookup reads a short window, reuses it and widens for distant keys',async()=>{
 const indexed=new Engine(),windows=[];
 const meta={duration:40,origin:1.123444,bitrate:600e6,video:{index:0,time_base:'1/90000'}};
 // Simulate the same IDR cadence at the two ends of a long GOP.
 const origin=101110;
 indexed.run=async (binary,args,{onLine})=>{
   const [from,to]=args[args.indexOf('-read_intervals')+1].split('%').map(Number);
   windows.push([from,to]);
   for(const t of [0,0.5,1,10,11,39]){
     const pts=origin+t*90000;
     if(pts/90000>=from-1&&(!to||pts/90000<to))onLine([pts,pts-3000,'K__'].join(','));
   }
 };
 const first=await indexed.adjacentKey('camera.mov',0,1,meta);
 const second=await indexed.adjacentKey('camera.mov',first,1,meta);
 assert.ok(Math.abs(first-0.5)<0.000001&&Math.abs(second-1)<0.000001);
 assert.equal(windows.length,1);
 assert.ok(windows[0][1]-windows[0][0]<3);
 assert.equal(await indexed.adjacentKey('camera.mov',first,-1,meta),0);
 assert.ok(Math.abs(await indexed.adjacentKey('camera.mov',second,1,meta)-10)<0.000001);
 assert.ok(windows.length>1);
 const count=windows.length;
 assert.ok(Math.abs(await indexed.adjacentKey('camera.mov',39,-1,meta)-11)<0.000001);
 assert.ok(windows.length>count);
});

test('abort during an active export waits for FFmpeg to exit and releases the temporary file',async()=>{
 const file=await sample('cancel-live','libx264','yuv420p');
 const controller=new AbortController(),out=path.join(dir,'cancel-live-out.mp4');
 const task=engine.cut(file,out,{start:0,end:6},{signal:controller.signal});
 const child=Array.from(engine.children)[0];
 assert.ok(child);
 await new Promise(resolve=>child.once('spawn',resolve));
 let closed=false;
 child.once('close',()=>{closed=true;});
 controller.abort();
 await assert.rejects(task,{name:'AbortError'});
 assert.equal(closed,true);
 assert.equal(engine.children.size,0);
 await assert.rejects(fs.stat(out),{code:'ENOENT'});
 assert.ok(!(await fs.readdir(dir)).some(n=>n.startsWith('.qingcut')));
});
