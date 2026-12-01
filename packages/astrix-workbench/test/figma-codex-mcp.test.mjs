import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createFigmaCodexMcp} from '../../../网页端/workbench/server/figma-codex-mcp.mjs';

const input={fileKey:'testFigmaFile',code:'return {id:"1:2"};',description:'Read a fixture node'};

async function fixture(t,mode='isolated'){
  const directory=await fs.mkdtemp(path.join(tmpdir(),'astrix-figma-transport-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const binary=path.join(directory,'codex-fixture.mjs'),trace=path.join(directory,'trace.jsonl');
  await fs.writeFile(binary,`#!${process.execPath}\n`+String.raw`
import fs from 'node:fs';
import readline from 'node:readline';
const args=process.argv.slice(2);
const mode=process.env.FIGMA_FIXTURE_MODE;
const endpoint='https://mcp.figma.com/mcp';
const emit=value=>process.stdout.write(JSON.stringify(value)+'\n');
const log=value=>fs.appendFileSync(process.env.FIGMA_FIXTURE_TRACE,JSON.stringify(value)+'\n');
const single=mode!=='mixed'&&mode!=='mixed-cannot-disable';
const disabled=args.some(arg=>arg.startsWith('mcp_servers.fixture_other=')&&arg.includes('enabled=false'));
if(args.includes('list')){
  log({phase:'inventory',disabled});
  const rows=[{name:'figma',enabled:true,auth_status:'o_auth',transport:{type:'streamable_http',url:endpoint}}];
  if(!single)rows.push({name:'fixture_other',enabled:mode==='mixed-cannot-disable'||!disabled,transport:{type:'stdio'}});
  emit(rows);
}else{
  log({phase:'start',disabled});
  const cli=readline.createInterface({input:process.stdin});
  for await(const line of cli){
    const request=JSON.parse(line);
    if(request.id===undefined)continue;
    let result;
    if(request.method==='initialize')result={userAgent:'fixture'};
    else if(request.method==='thread/start')result={thread:{id:'fixture-thread'}};
    else if(request.method==='mcpServerStatus/list'){
      log({phase:'runtime'});
      const data=[{name:'figma',httpOrigin:'https://mcp.figma.com',authStatus:'oAuth',tools:{use_figma:{
        name:'use_figma',inputSchema:{properties:{fileKey:{},code:{},description:{},skillNames:{}}}
      }}}];
      if(mode==='upload')data[0].tools.upload_assets={name:'upload_assets',inputSchema:{properties:{fileKey:{},count:{},nodeIds:{},currentPageId:{},scaleMode:{}}}};
      if(mode==='runtime-not-isolated')data.push({name:'fixture_other',runtimeStatus:'running',tools:{}});
      if(!single&&disabled)data.push({name:'fixture_other',runtimeStatus:'disabled',tools:{}});
      result={data};
    }else if(request.method==='mcpServer/tool/call'){
      log({phase:'tool',tool:request.params.tool});
      result={content:[{type:'text',text:request.params.tool==='upload_assets'?JSON.stringify(request.params.arguments):'{"id":"1:2"}'}]};
    }
    emit({id:request.id,result});
  }
}
`,{mode:0o700});
  const mcp=createFigmaCodexMcp({resolveCli:()=>binary,env:{
    ...process.env,FIGMA_FIXTURE_MODE:mode,FIGMA_FIXTURE_TRACE:trace,
  }});
  return {mcp,async events(){
    return (await fs.readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  }};
}

test('Figma-only launch reuses the identical inventory and still checks each new runtime',async t=>{
  const f=await fixture(t);
  await f.mcp.use(input);
  assert.deepEqual(await f.mcp.use(input),{id:'1:2'});
  assert.deepEqual((await f.events()).map(event=>event.phase),[
    'inventory','start','runtime','tool','inventory','start','runtime','tool',
  ]);
});

test('Figma launch rechecks the effective inventory after isolating another enabled server',async t=>{
  const f=await fixture(t,'mixed');
  assert.deepEqual(await f.mcp.use(input),{id:'1:2'});
  assert.deepEqual(await f.events(),[
    {phase:'inventory',disabled:false},{phase:'inventory',disabled:true},
    {phase:'start',disabled:true},{phase:'runtime'},{phase:'tool',tool:'use_figma'},
  ]);
});

test('Figma transport stops before launching if the effective inventory stays mixed',async t=>{
  const f=await fixture(t,'mixed-cannot-disable');
  await assert.rejects(f.mcp.use(input),{code:'FIGMA_MCP_NOT_ISOLATED'});
  assert.deepEqual((await f.events()).map(event=>event.phase),['inventory','inventory']);
});

test('Figma transport checks for an unexpected server even after reusing an isolated inventory',async t=>{
  const f=await fixture(t,'runtime-not-isolated');
  await assert.rejects(f.mcp.use(input),/仅使用官方 Figma MCP/);
  assert.deepEqual((await f.events()).map(event=>event.phase),['inventory','start','runtime']);
});

test('the official transport accepts Motion skill metadata and retains the skill allowlist',async t=>{
  const f=await fixture(t);
  assert.deepEqual(await f.mcp.use({...input,skillNames:'figma-use,figma-use-motion'}),{id:'1:2'});
  await assert.rejects(f.mcp.use({...input,skillNames:'figma-use,unregistered'}),{code:'FIGMA_MCP_INVALID_INPUT'});
  assert.equal((await f.events()).filter(event=>event.phase==='tool').length,1);
});

test('upload uses the exact instance descendant while its page must be an ordinary ID',async t=>{
  const f=await fixture(t,'upload');
  const fileKey=input.fileKey,nodeId='I7:8;9:10;11:12';
  assert.deepEqual(await f.mcp.prepareAssetUpload({fileKey,nodeId,currentPageId:'0:1',scaleMode:'FIT'}),
    {fileKey,count:1,nodeIds:[nodeId],currentPageId:'0:1',scaleMode:'FIT'});
  await assert.rejects(f.mcp.prepareAssetUpload({fileKey,nodeId,currentPageId:nodeId}),{code:'FIGMA_MCP_INVALID_INPUT'});
  await assert.rejects(f.mcp.prepareAssetUpload({fileKey,nodeId:'I7-8;9-10',currentPageId:'0:1'}),{code:'FIGMA_MCP_INVALID_INPUT'});
  assert.deepEqual((await f.events()).filter(event=>event.phase==='tool'),[{phase:'tool',tool:'upload_assets'}]);
});
