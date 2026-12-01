'use strict';

const {setTimeout: delay}=require('node:timers/promises');

function createLocalServiceSupervisor({
  launch,
  probeReady,
  onState=()=>{},
  startupTimeoutMs=30000,
  recoveryTimeoutMs=5000,
  stopTimeoutMs=1500,
  healthStopTimeoutMs=5000,
  probeIntervalMs=250,
  healthIntervalMs=2500,
  healthProbeTimeoutMs=1500,
  healthMissLimit=4,
  retryDelays=[350,1000,2500],
  healthyResetMs=60000,
  now=Date.now,
}){
  const lifetime=new AbortController();
  let child=null,startup=null,recovery=null,enabled=false,holds=0,attempts=0,readySince=null,lastError;
  let state='starting',reportedAttempt=0;

  function report(next,details={},error){
    state=next;
    onState({state:next,...details},error);
  }

  function watch(childProcess){
    const ended=new AbortController();
    let resolveExit;
    const entry={process:childProcess,ended,exit:new Promise(resolve=>{resolveExit=resolve;}),error:null};
    const finish=error=>{
      if(entry.error)return;
      entry.error=error;
      ended.abort(error);
      resolveExit();
      if(child!==entry)return;
      child=null;
      if(readySince!==null&&now()-readySince>=healthyResetMs)attempts=0;
      readySince=null;
      lastError=error;
      queueRecovery();
    };
    childProcess.on('error',error=>{
      // A spawn failure has no PID. A failed signal does not prove the
      // process has exited and must never trigger an overlapping launch.
      if(!childProcess.pid)finish(error);
    });
    childProcess.once('exit',(code,signal)=>finish(new Error(
      signal?'Local server exited after '+signal+'.':'Local server exited with code '+code+'.',
    )));
    return entry;
  }

  function stopChild(){
    const childProcess=child?.process;
    if(!childProcess||childProcess.killed)return;
    try{childProcess.kill('SIGTERM');}catch{}
  }

  function reportRecovering(attempt,error){
    if(state==='recovering'&&reportedAttempt===attempt)return;
    reportedAttempt=attempt;
    report('recovering',{attempt,maxAttempts:retryDelays.length,message:'本地服务已断开，正在恢复…'},error);
  }

  async function watchHealth(entry){
    const signal=AbortSignal.any([lifetime.signal,entry.ended.signal]);
    let misses=0;
    try{
      while(child===entry&&state==='ready'){
        await delay(healthIntervalMs,undefined,{signal,ref:false});
        if(holds){misses=0;continue;}
        const probeSignal=AbortSignal.any([signal,AbortSignal.timeout(healthProbeTimeoutMs)]);
        let ready=false;
        try{ready=await probeReady(probeSignal);}
        catch{} // A missed probe is counted alongside an incorrect health response.
        signal.throwIfAborted();
        if(ready||holds){misses=0;continue;}
        if(++misses<healthMissLimit)continue;

        // A process can survive after losing its HTTP listener or responsive
        // event loop. Drain only the child owned by this supervisor, with the
        // same graceful signal as normal application shutdown.
        lastError=new Error('Local server stopped responding to its health check.');
        reportRecovering(Math.min(attempts+1,retryDelays.length),lastError);
        stopChild();
        const exited=await Promise.race([
          entry.exit.then(()=>true),
          delay(healthStopTimeoutMs,undefined,{signal,ref:false}).then(()=>false),
        ]);
        if(!exited&&child===entry)report('failed',{message:'本地服务未能完成恢复。请保存工作后重开 Astrix。'},lastError);
        return;
      }
    }catch(error){
      if(!signal.aborted)report('failed',{message:'本地服务健康检查失败。请保存工作后重开 Astrix。'},error);
    }
  }

  function markReady(entry,details){
    readySince=now();
    report('ready',details);
    void watchHealth(entry);
  }

  async function launchAndWait(timeoutMs){
    lifetime.signal.throwIfAborted();
    const entry=watch(launch());
    child=entry;
    const timeout=AbortSignal.timeout(timeoutMs);
    const signal=AbortSignal.any([lifetime.signal,entry.ended.signal,timeout]);
    try{
      while(true){
        signal.throwIfAborted();
        const ready=await probeReady(signal);
        signal.throwIfAborted();
        if(ready)return entry;
        await delay(probeIntervalMs,undefined,{signal});
      }
    }catch(error){
      if(child===entry&&!lifetime.signal.aborted){
        stopChild();
        // The old child must release the port before another can launch.
        await Promise.race([entry.exit,delay(stopTimeoutMs,undefined,{signal:lifetime.signal,ref:false})]).catch(()=>{});
      }
      throw entry.error||(timeout.aborted?new Error('Local server did not become ready in time.'):error);
    }
  }

  function queueRecovery(){
    if(!enabled||lifetime.signal.aborted||holds||recovery||child||state==='failed')return;
    const maxAttempts=retryDelays.length;
    if(attempts>=maxAttempts){
      report('failed',{message:'本地服务未能自动恢复。请保存工作后重开 Astrix。'},lastError);
      return;
    }
    const attempt=attempts+1;
    reportRecovering(attempt,lastError);
    recovery=(async()=>{
      await delay(retryDelays[attempts],undefined,{signal:lifetime.signal});
      if(holds||lifetime.signal.aborted)return;
      attempts=attempt;
      const entry=await launchAndWait(recoveryTimeoutMs);
      if(entry.error)throw entry.error;
      lifetime.signal.throwIfAborted();
      markReady(entry,{message:'本地服务已恢复。刚才中断的操作请核对结果后再试。'});
    })().catch(error=>{
      if(lifetime.signal.aborted)return;
      lastError=error;
      if(child)report('failed',{message:'本地服务未能完成恢复。请保存工作后重开 Astrix。'},error);
    }).finally(()=>{
      recovery=null;
      queueRecovery();
    });
  }

  function start(){
    startup??=launchAndWait(startupTimeoutMs).then(entry=>{
      if(entry.error)throw entry.error;
      lifetime.signal.throwIfAborted();
      enabled=true;
      markReady(entry);
    });
    return startup;
  }

  function hold(){
    holds++;
    let released=false;
    return ()=>{
      if(released)return;
      released=true;
      holds--;
      queueRecovery();
    };
  }

  function stop(){
    if(lifetime.signal.aborted)return;
    lifetime.abort();
    stopChild();
  }

  return {start,hold,stop};
}

module.exports={createLocalServiceSupervisor};
