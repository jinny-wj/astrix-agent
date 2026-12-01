import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {EventEmitter, once} from 'node:events';
import http from 'node:http';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import supervisor from '../../../客户端/workbench/desktop/local-service-supervisor.cjs';

const {createLocalServiceSupervisor}=supervisor;

async function until(check){
  const deadline=Date.now()+4000;
  while(Date.now()<deadline){
    if(await check())return;
    await delay(5);
  }
  assert.fail('expected local service state');
}

class Child extends EventEmitter{
  constructor(pid){
    super();
    this.pid=pid;
    this.ready=true;
    this.killed=false;
    this.signals=[];
  }
  exit(code,signal){
    this.ready=false;
    this.emit('exit',code,signal);
  }
  kill(signal){
    this.killed=true;
    this.signals.push(signal);
    this.exit(null,signal);
    return true;
  }
}

function fixture(t,options={}){
  const children=[],events=[];
  const service=createLocalServiceSupervisor({
    launch(){
      const child=new Child(children.length+1);
      children.push(child);
      return child;
    },
    probeReady:async()=>children.at(-1)?.ready===true,
    onState:status=>events.push(status),
    retryDelays:[3,5,7],probeIntervalMs:3,startupTimeoutMs:200,recoveryTimeoutMs:50,stopTimeoutMs:20,
    ...options,
  });
  t.after(()=>service.stop());
  return {service,children,events,current:()=>children.at(-1),state:()=>events.at(-1)?.state};
}

test('unexpected backend exit recovers once and leaves stopped processes alone',async t=>{
  const f=fixture(t);
  await f.service.start();
  const first=f.current();
  assert.equal(f.state(),'ready');
  first.exit(null,'SIGTERM');
  first.emit('error',new Error('late signal error'));
  first.exit(1,null);
  await until(()=>f.children.length===2&&f.state()==='ready');
  assert.deepEqual(f.events.map(event=>event.state),['ready','recovering','ready']);
  assert.equal(f.events[1].attempt,1);
  assert.match(f.events[2].message,/已恢复/);
  f.service.stop();
  await delay(15);
  assert.equal(f.children.length,2);
  assert.deepEqual(first.signals,[]);
  assert.deepEqual(f.current().signals,['SIGTERM']);
});

test('closing and quitting block recovery until every cancelled close releases its hold',async t=>{
  const f=fixture(t,{retryDelays:[15,20]});
  await f.service.start();
  f.current().exit(1,null);
  const releaseClose=f.service.hold();
  const releaseQuit=f.service.hold();
  await delay(25);
  assert.equal(f.children.length,1);
  releaseQuit();
  releaseQuit();
  await delay(25);
  assert.equal(f.children.length,1);
  releaseClose();
  await until(()=>f.children.length===2&&f.state()==='ready');
  assert.equal(f.events.filter(event=>event.state==='recovering').at(-1).attempt,1);
});

test('rapid restart exits exhaust the budget and expose terminal failure',async t=>{
  const f=fixture(t,{retryDelays:[2,3]});
  await f.service.start();
  for(let attempt=1;attempt<=2;attempt++){
    f.current().exit(1,null);
    await until(()=>f.children.length===attempt+1&&f.state()==='ready');
  }
  f.current().exit(1,null);
  await until(()=>f.state()==='failed');
  assert.deepEqual(f.events.filter(event=>event.state==='recovering').map(event=>event.attempt),[1,2]);
  const release=f.service.hold();
  release();
  await delay(15);
  assert.equal(f.children.length,3);
});

test('healthy service resets the burst recovery budget',async t=>{
  let clock=0;
  const f=fixture(t,{now:()=>clock,healthyResetMs:50,retryDelays:[3]});
  await f.service.start();
  f.current().exit(1,null);
  await until(()=>f.children.length===2&&f.state()==='ready');
  clock=55;
  f.current().exit(1,null);
  await until(()=>f.children.length===3&&f.state()==='ready');
  assert.deepEqual(f.events.filter(event=>event.state==='recovering').map(event=>event.attempt),[1,1]);
});

test('a child that keeps the port during a recovery timeout prevents overlapping launches',async t=>{
  const children=[];
  const f=fixture(t,{
    retryDelays:[2,3],
    recoveryTimeoutMs:20,
    launch(){
      const child=new Child(children.length+1);
      child.ready=children.length===0;
      child.kill=signal=>{child.signals.push(signal);child.killed=true;return true;};
      children.push(child);
      return child;
    },
    probeReady:async()=>children.at(-1)?.ready===true,
  });
  await f.service.start();
  children[0].exit(1,null);
  await until(()=>f.state()==='failed');
  assert.equal(children.length,2);
  assert.deepEqual(children[1].signals,['SIGTERM']);
  children[1].exit(null,'SIGTERM');
  await delay(15);
  assert.equal(children.length,2);
});

test('startup failure and a borrowed service never start a recovery loop',async t=>{
  const borrowed=fixture(t);
  const resume=borrowed.service.hold();
  resume();
  borrowed.service.stop();
  assert.deepEqual(borrowed.children,[]);

  let attempts=0;
  const f=fixture(t,{launch(){
    attempts++;
    const child=new Child(undefined);
    queueMicrotask(()=>child.emit('error',new Error('fixture cannot spawn')));
    return child;
  }});
  await assert.rejects(f.service.start(),/fixture cannot spawn/);
  await delay(15);
  assert.equal(attempts,1);
  assert.deepEqual(f.events,[]);
});

test('a real child rebinds the exact loopback origin and keeps the instance profile',async t=>{
  const reservation=http.createServer().listen(0,'127.0.0.1');
  await once(reservation,'listening');
  const {port}=reservation.address();
  await new Promise((resolve,reject)=>reservation.close(error=>error?reject(error):resolve()));
  const origin='http://127.0.0.1:'+port;
  const source=`
    const app=require('node:http').createServer((_req,res)=>{
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({instance:'isolated-supervisor',profile:'test-profile'}));
    }).listen(${port},'127.0.0.1');
    process.on('SIGTERM',()=>app.close(()=>process.exit(0)));
  `;
  const children=[],events=[];
  const service=createLocalServiceSupervisor({
    launch(){
      const child=spawn(process.execPath,['-e',source],{stdio:'ignore'});
      children.push(child);
      return child;
    },
    async probeReady(signal){
      try{
        const response=await fetch(origin+'/__local/health',{signal});
        const body=await response.json();
        return body.instance==='isolated-supervisor'&&body.profile==='test-profile';
      }catch{return false;}
    },
    onState:status=>events.push(status),
    retryDelays:[20,30],probeIntervalMs:10,startupTimeoutMs:2000,recoveryTimeoutMs:2000,
  });
  t.after(()=>service.stop());
  await service.start();
  const first=children[0];
  first.kill('SIGTERM');
  await until(()=>children.length===2&&events.at(-1)?.state==='ready');
  assert.notEqual(first.pid,children[1].pid);
  assert.deepEqual(await (await fetch(origin+'/__local/health')).json(),{instance:'isolated-supervisor',profile:'test-profile'});
  const stopped=once(children[1],'exit');
  service.stop();
  await stopped;
});
