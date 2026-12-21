const {test}=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const {Engine}=require('../engine');

const executablePath=process.env.QINGCUT_EXE;
const mode=executablePath?'portable ZIP':'development Electron';
test(mode+' embeds the player, synchronizes marks and recovers after exit',
 {skip:process.platform!=='win32',timeout:150000},async()=>{
  const {_electron}=require('playwright-core');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'qingcut-desktop-'));
  const file=path.join(dir,'分数帧率 HEVC 10bit.mp4');
  const output=path.join(dir,'导出片段.mp4');
  const engine=new Engine();
  let app,page,pid;
  const players=()=>execFileSync('powershell.exe',['-NoProfile','-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid} AND Name='QingCut.Player.exe'" | ForEach-Object { $_.ProcessId }`],
    {encoding:'utf8'}).trim().split(/\s+/).filter(Boolean).map(Number);
  try{
    await engine.run('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=640x360:rate=30000/1001',
      '-t','9','-c:v','libx265','-pix_fmt','yuv420p10le','-x265-params','pools=2:log-level=error:open-gop=0:scenecut=0',
      '-g','50','-output_ts_offset','7',file]);
    const meta=await engine.probe(file);
    console.log('HEVC source',meta.origin,meta.duration,meta.video.start_time,meta.video.time_base);
    assert.ok(Math.abs(meta.origin-7)<0.001);
    const args=executablePath?[]:[path.resolve(__dirname,'..')];
    args.push('--user-data-dir='+path.join(dir,'profile'));
    app=await _electron.launch({executablePath:executablePath||require('electron'),args});
    page=await app.firstWindow();
    page.setDefaultTimeout(18000);
    page.on('pageerror',error=>console.error(error.message));
    await page.waitForSelector('#openEmpty');
    const info=await app.evaluate(({app,BrowserWindow,dialog},{file,output})=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
      dialog.showSaveDialog=async()=>({canceled:false,filePath:output});
      const win=BrowserWindow.getAllWindows()[0];
      return {pid:process.pid,packaged:app.isPackaged,hwnd:win.getNativeWindowHandle().readBigUInt64LE().toString()};
    },{file,output});
    pid=info.pid;
    assert.equal(info.packaged,!!executablePath);
    await page.evaluate(()=>{
      window.samples=new Map();
      window.cutApp.onPlayer(e=>{
        if(e.type==='bounds')window.lastBounds=e;
        if(e.type==='state'){
          if(window.lastState?.id!==e.id)window.samples.set(e.id,e);
          window.lastState=e;
        }
      });
    });
    const checkBounds=async visible=>{
      await page.waitForFunction(({visible,hwnd})=>{
        const r=document.querySelector('.screen').getBoundingClientRect();
        const b=window.lastBounds,d=devicePixelRatio;
        return b?.parent===hwnd && b.visible===visible &&
          b.x===Math.round(r.left*d) && b.y===Math.round(r.top*d) &&
          b.width===Math.round(r.right*d)-b.x && b.height===Math.round(r.bottom*d)-b.y;
      },{visible,hwnd:info.hwnd});
    };
    const checkVideo=async()=>{
      const video=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-File',
        path.join(__dirname,'inspect-window.ps1'),info.hwnd],{encoding:'utf8'}));
      const {width,height}=await page.evaluate(()=>window.lastBounds);
      assert.deepEqual(video,{width,height});
      console.log('Visible mpv output',video);
    };
    const ready=async()=>{
      await page.waitForFunction(()=>!document.querySelector('#play').disabled&&window.lastState?.restarted&&window.lastState.paused);
      await checkBounds(true);
    };
    const at=async time=>page.waitForFunction(t=>{
      const state=window.lastState;
      return state?.paused&&state.restarted&&Math.abs(state.time-t)<0.001&&Math.abs(Number(document.querySelector('#seek').value)-t)<1e-7;
    },time);
    await page.click('#openEmpty');
    await ready();
    console.log('Initial player state',await page.evaluate(()=>[window.lastState,window.lastBounds]));
    assert.match(await page.innerText('#metadata'),/HEVC 10-bit · 4:2:0/);
    assert.match(await page.innerText('#decoder'),/丢帧 \d+/);
    assert.ok(Math.abs(await page.evaluate(()=>window.lastState.time))<0.001);
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(940,720));
    await page.waitForFunction(()=>innerWidth<1000);
    await checkBounds(true);
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
    await page.waitForFunction(()=>devicePixelRatio>=1.25);
    await checkBounds(true);
    await checkVideo();
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
    await page.click('#fullscreen');
    await page.waitForSelector('body.fullscreen');
    await checkBounds(true);
    await checkVideo();
    await page.click('#play');
    await page.waitForFunction(()=>!window.lastState.paused&&window.lastState.time>0.15);
    const step=50*1001/30000;
    await page.click('#nextKey');
    await at(step);
    await page.keyboard.press('i');
    await page.waitForFunction(()=>document.getElementById('start').value==='00:00:01.668');
    await page.evaluate(()=>{
      document.querySelector('#nextKey').click();
      document.querySelector('#nextKey').click();
      document.querySelector('#setEnd').click();
    });
    await at(3*step);
    await page.waitForFunction(()=>document.getElementById('end').value==='00:00:05.005');
    const range=await page.evaluate(()=>{
      const a=document.querySelector('.rail').getBoundingClientRect();
      const b=document.querySelector('#range').getBoundingClientRect();
      return {start:(b.left-a.left)/a.width,end:(b.right-a.left)/a.width};
    });
    assert.ok(Math.abs(range.start-step/meta.duration)<0.001&&Math.abs(range.end-3*step/meta.duration)<0.001);
    await page.click('#export');
    await page.waitForSelector('#confirm[open]');
    await checkBounds(false);
    assert.match(await page.innerText('#planned'),/01\.668[\s\S]*05\.005[\s\S]*0\.000 秒/);
    await page.click('#save');
    await page.waitForSelector('#reveal:visible');
    await checkBounds(true);
    const packets=async source=>JSON.parse(await engine.run('ffprobe',[
      '-v','error','-select_streams','V:0','-show_data_hash','sha256','-show_entries','packet=data_hash','-of','json',source
    ])).packets.map(p=>p.data_hash);
    const original=await packets(file);
    assert.ok(original.length>=150&&original.every(hash=>hash.startsWith('SHA256:')));
    assert.deepEqual(await packets(output),original.slice(50,150));
    await page.keyboard.press('Escape');
    await page.waitForSelector('body.fullscreen',{state:'detached'});
    await checkBounds(true);
    await page.hover('#prevKey');
    await page.mouse.down();
    await page.waitForFunction(t=>window.lastState.paused&&window.lastState.time<t+0.001,step);
    await page.mouse.up();
    const stopped=await page.evaluate(()=>window.lastState.time);
    await page.waitForTimeout(550);
    assert.equal(await page.evaluate(()=>window.lastState.time),stopped);
    await page.evaluate(()=>{
      const seek=document.getElementById('seek');
      for(const time of [1,6,3,0,4,2]){
        seek.value=time;
        seek.dispatchEvent(new Event('input'));
      }
    });
    await page.waitForFunction(()=>window.lastState.paused&&Math.abs(window.lastState.time-2)<0.04&&
      Math.abs(Number(document.querySelector('#seek').value)-window.lastState.time)<1e-7);
    const first=players();
    assert.equal(first.length,1);
    await page.evaluate(()=>{window.lastState=window.lastBounds=null;});
    await page.click('#open');
    await ready();
    const second=players();
    assert.equal(second.length,1);
    assert.notEqual(first[0],second[0]);
    await page.click('#nextKey');
    await at(step);
    process.kill(second[0]);
    await page.waitForSelector('#retry:visible');
    await page.evaluate(()=>{window.lastState=window.lastBounds=null;});
    await page.click('#retry');
    await ready();
    await at(step);
    await page.click('#nextKey');
    await at(2*step);
    await page.click('.screen');
    await page.keyboard.press('Space');
    await page.waitForFunction(t=>!window.lastState.paused&&window.lastState.time>t+0.15,2*step);
    const previousId=await page.evaluate(()=>window.lastState.id);
    await page.keyboard.press('o');
    await page.waitForFunction(id=>window.lastState.id>id&&document.getElementById('end').value!=='00:00:09.009',previousId);
    const mark=await page.evaluate(()=>({
      state:window.samples.get(window.lastState.id),end:document.getElementById('end').value
    }));
    assert.equal(mark.state.paused,false);
    assert.equal(mark.end,new Date(Math.round(mark.state.time*1000)).toISOString().slice(11,23));
    await page.keyboard.press('Space');
    await page.waitForFunction(()=>window.lastState.paused);
    await app.close();
    app=null;
    assert.deepEqual(players(),[]);
  }catch(error){
    if(page&&!page.isClosed())console.error(await page.evaluate(()=>({
      status:document.getElementById('status')?.innerText,state:window.lastState,bounds:window.lastBounds,
      clock:document.getElementById('clock')?.innerText,scale:devicePixelRatio,screen:document.querySelector('.screen')?.getBoundingClientRect().toJSON()
    })).catch(()=>null));
    throw error;
  }finally{
    await app?.close();
    await fs.rm(dir,{recursive:true,force:true,maxRetries:5});
  }
});
