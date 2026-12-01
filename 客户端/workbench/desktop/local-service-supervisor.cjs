'use strict';

const {setTimeout: delay}=require('node:timers/promises');

function createLocalServiceSupervisor({
  launch,
  probeReady,
  onState=()=>{},
  startupTimeoutMs=30000,
  recoveryTimeoutMs=5000,
  stopTimeoutMs=1500,
  probeIntervalMs=250,
  retryDelays=[350,1000,2500],
  healthyResetMs=60000,
  now=Date.now,
}){
  const lifetime=new AbortController();
  let child=null,startup=null,recovery=null,enabled=false,holds=0,attempts=0,readySince=null,lastError;
  let state='starting';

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
    report('recovering',{attempt,maxAttempts,message:'本地服务已断开，正在恢复…'},lastError);
    recovery=(async()=>{
      await delay(retryDelays[attempts],undefined,{signal:lifetime.signal});
      if(holds||lifetime.signal.aborted)return;
      attempts=attempt;
      const entry=await launchAndWait(recoveryTimeoutMs);
      if(entry.error)throw entry.error;
      lifetime.signal.throwIfAborted();
      readySince=now();
      report('ready',{message:'本地服务已恢复。刚才中断的操作请核对结果后再试。'});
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
      readySince=now();
      report('ready');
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
