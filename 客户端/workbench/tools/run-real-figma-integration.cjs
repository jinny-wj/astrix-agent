'use strict';
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {constants,tmpdir}=require('node:os');
const path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');

async function run(){
  const electron=require('electron');
  const temporary=await mkdtemp(path.join(tmpdir(),'astrix-figma-test-'));
  try{
    const runner=path.join(__dirname,'test-real-figma-integration.cjs');
    const child=spawn(electron,[runner,...process.argv.slice(2)],{
      env:{...process.env,ASTRIX_FIGMA_TEST_TEMP_BASE:temporary},
      stdio:'inherit',
    });
    const interrupt=()=>child.kill('SIGINT');
    const terminate=()=>child.kill('SIGTERM');
    process.on('SIGINT',interrupt);
    process.on('SIGTERM',terminate);
    try{
      const [code,signal]=await once(child,'close');
      process.exitCode=code??(128+(constants.signals[signal]||0));
    }finally{
      process.removeListener('SIGINT',interrupt);
      process.removeListener('SIGTERM',terminate);
    }
  }finally{
    // Chromium helpers can still write profile files just after Electron exits.
    await delay(250);
    try{
      await rm(temporary,{recursive:true,force:true,maxRetries:5,retryDelay:100});
    }catch(error){
      console.warn('Could not clean the isolated Figma test directory:',error.message);
    }
  }
}

run().catch(error=>{
  console.error('Could not run the Figma integration test:',error.message);
  process.exitCode=1;
});
