const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');

class NativePlayer {
  requests=new Map();
  serial=0;
  stopped=false;

  constructor(exe,handle,onEvent){
    this.child=spawn(exe,[handle.readBigUInt64LE().toString()],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    this.onEvent=onEvent;
    this.ready=this.wait(0,'ready',15000);
    this.closed=new Promise(resolve=>this.child.once('close',code=>{
      clearTimeout(this.killTimer);
      if(!this.stopped)this.fail(new Error('内嵌播放器已退出 ('+code+')'));
      resolve(code);
    }));
    this.child.on('error',e=>this.fail(e));
    this.child.stdin.on('error',e=>this.fail(e));
    this.child.stderr.resume();
    createInterface({input:this.child.stdout}).on('line',line=>{
      if(this.stopped)return;
      let event;
      try{event=JSON.parse(line);}catch{return;}
      if(event.type==='error')return this.fail(new Error(event.message));
      const id=event.type==='ready'?0:event.id;
      const request=this.requests.get(id);
      if(request?.type===event.type && (!request.restart||event.restarted)){
        this.requests.delete(id);
        clearTimeout(request.timer);
        request.resolve(event);
      }
      this.onEvent(event);
    });
  }

  wait(id,type,ms,restart=false){
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.fail(new Error(type==='ready'?'内嵌播放器启动超时':'内嵌播放器响应超时')),ms);
      this.requests.set(id,{type,restart,resolve,reject,timer});
    });
  }

  async command(message){
    if(this.stopped)throw new Error('内嵌播放器未运行');
    const bounds=message.op==='bounds';
    if(!bounds && this.active)throw new Error('上一条播放指令尚未完成');
    if(!bounds)this.active=true;
    const id=++this.serial;
    const result=this.wait(id,bounds?'bounds':'state',30000,['load','seek'].includes(message.op));
    try{
      this.child.stdin.write(JSON.stringify({...message,id})+'\n');
      return await result;
    }finally{if(!bounds)this.active=false;}
  }

  fail(error){
    if(this.stopped)return;
    this.stop(error);
    this.onEvent({type:'error',message:error.message});
  }

  stop(error=new Error('内嵌播放器已停止')){
    if(!this.stopped){
      this.stopped=true;
      for(const request of this.requests.values()){
        clearTimeout(request.timer);
        request.reject(error);
      }
      this.requests.clear();
      this.child.stdin.end();
      if(this.child.exitCode===null && this.child.signalCode===null){
        this.killTimer=setTimeout(()=>this.child.kill(),1500);
        this.killTimer.unref();
      }
    }
    return this.closed;
  }
}
module.exports={NativePlayer};
