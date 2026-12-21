const {spawn} = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
class Engine {
  constructor(ffmpeg='ffmpeg', ffprobe='ffprobe') { this.ffmpeg=ffmpeg; this.ffprobe=ffprobe; this.children=new Set(); }
  run(binary,args,{signal,onProgress,onLine}={}) {
    return new Promise((resolve,reject)=>{
      const child=spawn(binary,args,{windowsHide:true,signal}); this.children.add(child);
      let out='',err='',pending='';
      child.stdout.on('data',d=>{ if(onProgress||onLine){pending+=d; const lines=pending.split('\n');pending=lines.pop();for(const line of lines){if(onLine){onLine(line);continue;}const [k,v]=line.trim().split('=');if(k==='out_time_us')onProgress(Number(v)/1e6);}} else {out+=d; if(out.length>16*1024*1024)child.kill();} });
      child.stderr.on('data',d=>{err=(err+d).slice(-12000);});
      // On Windows an AbortError can precede release of the output file.
      // Let close finish before callers try to remove a partial export.
      let failure;
      child.once('error',e=>{failure=e;});
      child.once('close',code=>{
        this.children.delete(child);
        if(failure)return reject(failure);
        if(onLine&&pending)onLine(pending);
        if(code===0)resolve(out);
        else reject(new Error(signal?.aborted?'操作已取消':err || `无法运行 ${path.basename(binary)} (${code})`));
      });
    });
  }
  async probe(file,signal) {
    const info=JSON.parse(await this.run(this.ffprobe,['-v','error','-show_format','-show_streams','-of','json',file],{signal}));
    const video=info.streams.find(s=>s.codec_type==='video' && !s.disposition?.attached_pic);
    const duration=Number(info.format.duration);
    if(!video || !Number.isFinite(duration) || duration<=0)throw new Error('文件没有可读取的视频轨道或时长。');
    return {duration,video,origin:Number(info.format.start_time)||0,codec:video.codec_name,width:video.width,height:video.height,pixelFormat:video.pix_fmt,bitrate:Number(info.format.bit_rate)||0,size:Number(info.format.size),streams:info.streams};
  }
  async keys(file,position,meta,signal,direction=0) {
    // Keep short, sorted windows for this open file only. Large scans still
    // retain just the two nearest boundaries if the window fills up.
    const cache=this.index?.meta===meta && this.index.file===file
      ? this.index : (this.index={file,meta,windows:[]});
    const epsilon=1e-7;
    const [num,den]=meta.video.time_base.split('/').map(Number);
    const tick=num/den;
    const beforeLimit=position+(direction<0?-epsilon:epsilon);
    const afterLimit=position+(direction>0?epsilon:-epsilon);
    const find=async(from,to,records)=>{
      let before,after;
      const consider=frame=>{
        if(frame.time<=beforeLimit && (!before||frame.time>before.time))before=frame;
        if(frame.time>=afterLimit && (!after||frame.time<after.time))after=frame;
      };
      if(records)records.forEach(consider);
      else {
        const frames=[];
        // ffprobe intervals use absolute media timestamps. Seek back far
        // enough for packet reordering, and never assume a constant FPS.
        const start=(from+meta.origin).toFixed(6);
        const stop=to===meta.duration?'':(to+meta.origin+1).toFixed(6);
        await this.run(this.ffprobe,['-v','error','-read_intervals',start+'%'+stop,
          '-select_streams',String(meta.video.index),'-show_entries','packet=pts,dts,flags',
          '-of','csv=p=0',file],{signal,onLine:line=>{
          const [pts,dts,flags]=line.split(',');
          if(!flags?.includes('K')||flags.includes('D'))return;
          // ffprobe reports start_time to microseconds. A first key at a
          // fractional tick can otherwise be skipped, or revisited as "next".
          const delta=Number(pts)*tick-meta.origin;
          const time=Math.abs(delta)<=0.0000005 ? 0 : delta;
          if(!Number.isFinite(time)||time< -epsilon||time>=meta.duration)return;
          const frame={time:Math.max(0,time),dts:Number(dts)*tick-meta.origin};
          consider(frame);
          if(frames.length<=4096)frames.push(frame);
        }});
        if(frames.length<=4096){
          cache.windows.unshift({from,to,frames});
          cache.windows.length=Math.min(8,cache.windows.length);
        }
      }
      const left=before && (before.time>=from-epsilon || from===0);
      const right=after && (after.time<=to+epsilon || to===meta.duration);
      if((direction>0||left||from===0) && (direction<0||right||to===meta.duration)){
        return {before:before?.time??(direction?null:0),after:after?.time??(direction?null:meta.duration),endDts:after?.dts,tick};
      }
    };
    signal?.throwIfAborted();
    for(const {from,to,frames} of cache.windows){
      if(position<from || position>to)continue;
      const hit=await find(from,to,frames);
      if(hit)return hit;
    }
    // A symmetric 12 s scan can read nearly a gigabyte of camera footage.
    // Limit the first directional lookup by bitrate, then widen for long GOPs.
    // Keep the extra second in find() for reordered packets.
    const initial=direction ? Math.min(6,Math.max(1,768e6/(meta.bitrate||1))) : 6;
    for(const span of new Set([initial,6,30,300,3600,meta.duration+1])){
      const short=span===initial&&initial<6;
      const from=Math.max(0,position-(short&&direction>0?0.5:span));
      const to=Math.min(meta.duration,position+(short&&direction<0?0.5:span));
      const hit=await find(from,to);
      if(hit)return hit;
    }
    throw new Error('无法找到裁切边界的关键帧。');
  }
  async adjacentKey(file,position,direction,meta,signal) {
    if(!Number.isFinite(position)||position<0||position>meta.duration||![1,-1].includes(direction))throw new Error('无效的关键帧位置');
    if((position===0&&direction<0)||(position===meta.duration&&direction>0))return null;
    const keys=await this.keys(file,position,meta,signal,direction);
    return direction<0?keys.before:keys.after;
  }
  async plan(file,start,end,meta,signal) {
    if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end>meta.duration+0.001||end<=start)throw new Error('请设置有效的起点和终点。');
    const a=start===0?{before:0}:await this.keys(file,start,meta,signal);
    const b=end>=meta.duration?{after:meta.duration}:await this.keys(file,end,meta,signal);
    const result={start:a.before,end:b.after,requestedStart:start,requestedEnd:end};
    // Output -t is checked against DTS. With B-frames it can include the
    // next GOP. Drop from its first decoding timestamp on this video track
    // only, leaving the requested audio duration and payloads unchanged.
    if(Number.isFinite(b.endDts)&&b.endDts<b.after && b.endDts>a.before){
      result.videoStop=b.endDts-a.before-b.tick/2;
    }
    return result;
  }
  async cut(file,destination,plan,{signal,onProgress}={}) {
    const temp=path.join(path.dirname(destination),`.qingcut-${require('node:crypto').randomUUID()}.mp4`);
    try {
      await this.run(this.ffmpeg,['-hide_banner','-v','warning','-nostdin','-n','-ss',String(plan.start),'-i',file,'-t',String(plan.end-plan.start),'-map','0:v','-map','0:a?','-map_metadata','0','-map_chapters','-1','-c','copy',
        ...(Number.isFinite(plan.videoStop)?['-bsf:V:0', "noise=drop='gte(dts*tb,"+plan.videoStop.toFixed(9)+")'"]:[]),
        '-avoid_negative_ts','make_zero','-movflags','+faststart','-progress','pipe:1',temp],{signal,onProgress});
      // Exclusive copy: never overwrite an existing file or the original, even after a race.
      signal?.throwIfAborted();
      await fs.copyFile(temp,destination,require('node:fs').constants.COPYFILE_EXCL);
      if(signal?.aborted){await fs.rm(destination,{force:true});signal.throwIfAborted();}
    } finally {await fs.rm(temp,{force:true});}
  }
  async proxy(file,destination,{signal,onProgress}={}) {
    await this.run(this.ffmpeg,['-hide_banner','-v','warning','-nostdin','-y','-i',file,'-map','0:V:0','-map','0:a:0?','-vf','scale=w=960:h=540:force_original_aspect_ratio=decrease:force_divisible_by=2','-c:v','libx264','-preset','ultrafast','-crf','25','-pix_fmt','yuv420p','-c:a','aac','-b:a','96k','-movflags','+faststart','-progress','pipe:1',destination],{signal,onProgress});
  }
  stop(){for(const c of this.children)c.kill();}
}
module.exports={Engine};
