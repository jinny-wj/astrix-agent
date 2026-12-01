import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {setTimeout as pause} from 'node:timers/promises';
import {codexChildEnv,findCodexCli} from './codex-cli.mjs';
import {normalizeFigmaNodeId,normalizeFigmaPageId} from '../frontend-tools/figma-file-path.mjs';

const endpoint='https://mcp.figma.com/mcp';
const serverName='figma';
const maxOutput=8*1024*1024;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const serverId=/^[a-zA-Z0-9_-]{1,128}$/;
const sessionIdPattern=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function failure(message,code='FIGMA_MCP_UNAVAILABLE',status=502) {
  return Object.assign(new Error(message),{code,status});
}

function aborted() {
  return new DOMException('Figma 请求已取消。','AbortError');
}

function signalProcess(child,signal) {
  if(process.platform!=='win32'&&child.pid)try{process.kill(-child.pid,signal);return;}catch{}
  try{child.kill(signal);}catch{}
}

async function run(bin,args,{env,cwd,signal,timeout},operation) {
  if(signal?.aborted)throw aborted();
  let child;
  try {child=spawn(bin,args,{cwd,env,stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32',windowsHide:true});}
  catch {throw failure('无法启动用于 Figma MCP 的本机 Codex CLI。');}
  let closed=false,bytes=0;
  const exit=new Promise(resolve=>child.once('close',code=>{closed=true;resolve(code);}));
  let interrupt;
  const interrupted=new Promise((_,reject)=>{interrupt=reject;});
  const cancel=()=>interrupt(aborted());
  const timeoutError=()=>failure('Figma MCP 响应超时，客户端未收到执行确认。','FIGMA_MCP_TIMEOUT',504);
  const onOutput=chunk=>{
    bytes+=chunk.length;
    if(bytes>maxOutput)interrupt(failure('Figma MCP 响应超出大小限制，结果未采用。','FIGMA_MCP_OUTPUT_LIMIT'));
  };
  const timer=setTimeout(()=>interrupt(timeoutError()),timeout);
  timer.unref();
  signal?.addEventListener('abort',cancel,{once:true});
  child.once('error',()=>interrupt(failure('无法运行用于 Figma MCP 的本机 Codex CLI。')));
  child.stdin.on('error',()=>{});
  child.stdout.on('data',onOutput);
  child.stderr.on('data',onOutput);
  try {
    if(signal?.aborted)cancel();
    return await Promise.race([interrupted,Promise.resolve().then(()=>operation(child,exit))]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',cancel);
    if(!closed) {
      child.stdin.end();
      signalProcess(child,'SIGTERM');
      const force=setTimeout(()=>signalProcess(child,'SIGKILL'),300);
      force.unref();
      try{await exit;}finally{clearTimeout(force);}
    }
  }
}

function readInventory(child,exit) {
  const chunks=[];
  let bytes=0;
  child.stdout.on('data',chunk=>{
    bytes+=chunk.length;
    if(bytes<=maxOutput)chunks.push(chunk);
  });
  child.stdin.end();
  return exit.then(code=>{
    if(code!==0)throw failure('本机 Codex 未能读取 MCP 启用状态，请检查已安装版本。');
    let rows;
    try{rows=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{}
    if(!Array.isArray(rows))throw failure('本机 Codex 未返回可识别的 MCP 启用状态。');
    // Project configuration is only consulted by the stock CLI. Keep just the
    // effective permission and transport metadata needed to scope this process.
    return rows.map(row=>({name:row?.name,enabled:row?.enabled===true,transport:row?.transport?.type,
      isOfficial:row?.transport?.type==='streamable_http'&&row.transport.url===endpoint,
      hasOAuth:row?.auth_status==='o_auth'}));
  });
}

function rpcClient(child,exit) {
  let nextId=0,pending,broken,buffer='';
  const figmaStartup=new Map();
  const decoder=new StringDecoder('utf8');
  const write=value=>child.stdin.write(JSON.stringify(value)+'\n');
  const stop=error=>{broken=error;pending?.reject(error);pending=undefined;};
  function accept(line) {
    let packet;
    try{packet=JSON.parse(line);}catch{stop(failure('Codex App Server 返回了无法识别的结果。'));return;}
    if(!object(packet))return;
    if(typeof packet.method==='string') {
      if(packet.id!==undefined)write({id:packet.id,error:{code:-32601,message:'Interactive requests are unavailable in this Figma transport.'}});
      if(packet.method==='mcpServer/startupStatus/updated'&&packet.params?.name===serverName){
        const {threadId,status,failureReason,error}=packet.params;
        const requiresAuthorization=failureReason==='reauthenticationRequired'||
          typeof error==='string'&&/OAuth authorization required/i.test(error);
        figmaStartup.set(threadId,{status,requiresAuthorization});
      }
      return;
    }
    if(!pending||packet.id!==pending.id)return;
    const request=pending;
    pending=undefined;
    if(packet.error) {
      const unsupported=packet.error.code===-32601;
      request.reject(unsupported?failure('本机 Codex 版本不支持所需的 Figma MCP 调用。'):toolFailure(packet.error));
    } else request.resolve(packet.result);
  }
  child.stdout.on('data',chunk=>{
    if(broken)return;
    buffer+=decoder.write(chunk);
    if(Buffer.byteLength(buffer)>maxOutput){stop(failure('Figma MCP 响应超出大小限制。'));return;}
    const lines=buffer.split('\n');
    buffer=lines.pop();
    for(const line of lines)if(line.trim()&&!broken)accept(line);
  });
  void exit.then(()=>{
    if(!broken&&buffer.trim())accept(buffer+decoder.end());
    if(!broken)stop(failure('Codex App Server 已退出，Figma 未返回确认。'));
  });
  return {
    call(method,params,timeout){
      if(broken)return Promise.reject(broken);
      const id=++nextId;
      return new Promise((resolve,reject)=>{
        const timer=timeout&&setTimeout(()=>stop(failure('本机 Codex App Server 启动超时，Figma 未执行。','FIGMA_MCP_START_TIMEOUT',504)),timeout);
        timer?.unref();
        pending={id,resolve(value){clearTimeout(timer);resolve(value);},reject(error){clearTimeout(timer);reject(error);}};
        write({id,method,params});
      });
    },
    notify(method){if(!broken)write({method});},
    startup(threadId){return figmaStartup.get(threadId);},
  };
}

function toolFailure(result) {
  const details=result?.structuredContent;
  const upstreamCode=[details?.error_code,details?.code,result?.code].find(value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(value));
  const summary=[upstreamCode,result?.message,...(Array.isArray(result?.content)?result.content.filter(item=>item?.type==='text').map(item=>item.text):[])].filter(value=>typeof value==='string').join(' ').slice(0,4000);
  let resultError;
  if(/not_logged_in|unauthenti[cz]ated|\b401\b|sign in|oauth.login/i.test(summary))resultError=failure('本机 Codex 的 Figma OAuth 未登录或已失效。','FIGMA_MCP_AUTH_REQUIRED',409);
  else if(/access.denied|could not access|does not have access|forbidden|\b403\b|permission|edit access|not authorized/i.test(summary))resultError=failure('当前授权的 Figma 账号无法访问或编辑这份稿件。','FIGMA_MCP_PERMISSION_DENIED',403);
  else if(/not.found|\b404\b/i.test(summary))resultError=failure('Figma 找不到当前文件，或当前账号无权访问。','FIGMA_MCP_FILE_UNAVAILABLE',404);
  else if(/rate.limit|too many requests|\b429\b/i.test(summary))resultError=failure('Figma 当前请求过多，请稍后重试。','FIGMA_MCP_RATE_LIMIT',429);
  else resultError=failure('Figma MCP 返回执行失败，未确认本次操作。','FIGMA_MCP_TOOL_ERROR');
  if(upstreamCode)resultError.upstreamCode=upstreamCode;
  return resultError;
}

function resultData(result) {
  if(!object(result)||!Array.isArray(result.content))throw failure('Figma MCP 未返回可验证的结果。','FIGMA_MCP_INVALID_RESULT');
  if(result.isError===true||result.structuredContent?.error_code)throw toolFailure(result);
  if(object(result.structuredContent))return result.structuredContent;
  const found=[];
  for(const item of result.content)if(item?.type==='text'&&typeof item.text==='string'){
    try{const parsed=JSON.parse(item.text);if(object(parsed))found.push(parsed);}catch{}
  }
  if(found.length!==1)throw failure('Figma MCP 未返回唯一的 JSON 结果，无法确认操作。','FIGMA_MCP_INVALID_RESULT');
  return found[0];
}

function hasOfficialRegistration(rows) {
  const row=rows.filter(item=>item.enabled&&item.name===serverName);
  return row.length===1&&row[0].isOfficial&&row[0].hasOAuth;
}

export function createFigmaCodexMcp({env=process.env,resolveCli=findCodexCli}={}) {
  const childEnv=codexChildEnv(env);
  const sessions=new Map();
  async function withRegistration(operation,signal) {
    if(signal?.aborted)throw aborted();
    const desktop=resolveCli({...env,ASTRIX_SURFACE:'desktop'});
    const standalone=resolveCli({...env,ASTRIX_SURFACE:'web'});
    const binaries=[...new Set([desktop,standalone].filter(Boolean))];
    if(!binaries.length)throw failure('未找到用于 Figma MCP 的本机 Codex CLI。');
    const directory=await fs.mkdtemp(path.join(tmpdir(),'astrix-figma-mcp-'));
    try {
      const cwd=directory;
      const fixed=['--disable','hooks','--disable','apps',
        '--config','plugins."openai-developers@openai-curated-remote".enabled=false'];
      const direct=['--disable','plugins','--config',`mcp_servers.figma={url=${JSON.stringify(endpoint)}}`];
      const inventory=(bin,flags)=>run(bin,[...flags,'mcp','list','--json'],{env:childEnv,cwd,signal,timeout:5000},readInventory);
      let bin,initial,selectedFlags;
      for(const candidate of binaries){
        for(const flags of [[...fixed,...direct],fixed]){
          const rows=await inventory(candidate,flags).catch(error=>{
            if(error.name==='AbortError')throw error;
            return [];
          });
          if(hasOfficialRegistration(rows)){
            bin=candidate;initial=rows;selectedFlags=flags;break;
          }
        }
        if(bin)break;
      }
      if(!bin)throw failure('当前本机 Codex 没有已授权的官方 Figma MCP 连接。','FIGMA_MCP_AUTH_REQUIRED',409);
      const scoped=[...selectedFlags];
      for(const row of initial)if(row.enabled&&row.name!==serverName){
        if(typeof row.name!=='string'||!serverId.test(row.name)||!['stdio','streamable_http'].includes(row.transport))throw failure('无法隔离当前 Codex 的其他 MCP 连接。');
        // Plugin-supplied servers need complete disabled entries. A dotted
        // enabled=false alone does not define a valid transport for them.
        const transport=row.transport==='stdio'?'command="false"':`url=${JSON.stringify(endpoint)}`;
        scoped.push('--config',`mcp_servers.${row.name}={${transport},enabled=false}`);
      }
      let effective=initial;
      // The first inventory already verifies exactly these settings when no
      // additional server had to be disabled. Runtime verification still
      // runs against the new isolated app-server in both cases.
      if(scoped.length!==selectedFlags.length){
        try{effective=await inventory(bin,scoped);}
        catch(error){
          if(error.name==='AbortError'||error.code==='FIGMA_MCP_TIMEOUT')throw error;
          throw failure('本机 Codex 无法把官方 Figma MCP 与其他连接隔离。','FIGMA_MCP_NOT_ISOLATED',409);
        }
      }
      if(!hasOfficialRegistration(effective)||effective.some(row=>row.enabled&&row.name!==serverName))throw failure('本机 Codex 无法把官方 Figma MCP 与其他连接隔离。','FIGMA_MCP_NOT_ISOLATED',409);

      const disabledNames=new Set(effective.filter(row=>!row.enabled&&typeof row.name==='string').map(row=>row.name));
      return await operation({bin,scoped,cwd,disabledNames});
    } finally {
      await fs.rm(directory,{recursive:true,force:true});
    }
  }

  function runFigma(operation,signal) {
    return withRegistration(({bin,scoped,cwd,disabledNames})=>run(bin,['app-server','--stdio',...scoped],{env:childEnv,cwd,signal,timeout:90000},async(child,exit)=>{
        const rpc=rpcClient(child,exit);
        await rpc.call('initialize',{
          clientInfo:{name:'astrix-figma-mcp',title:'Astrix Figma',version:'1.0.0'},
          capabilities:{experimentalApi:true,requestAttestation:false},
        },12000);
        rpc.notify('initialized');
        const started=await rpc.call('thread/start',{cwd,ephemeral:true,approvalPolicy:'never',sandbox:'read-only'});
        const threadId=started?.thread?.id;
        if(typeof threadId!=='string'||!threadId)throw failure('Codex 未能为 Figma MCP 建立临时会话。');
        const call=(tool,arguments_)=>rpc.call('mcpServer/tool/call',{threadId,server:serverName,tool,arguments:arguments_}).then(resultData);
        const deadline=Date.now()+18000;
        do{
          signal?.throwIfAborted();
          const startup=rpc.startup(threadId);
          if(startup?.requiresAuthorization)throw failure('Figma 要求重新授权本机 Codex 的写入连接。','FIGMA_MCP_AUTH_REQUIRED',409);
          if(['failed','cancelled'].includes(startup?.status))throw failure('官方 Figma MCP 连接启动失败。');
          const status=await rpc.call('mcpServerStatus/list',{threadId,detail:'toolsAndAuthOnly'});
          // Older App Servers also report disabled configuration entries.
          const rows=Array.isArray(status?.data)?status.data.filter(row=>!(row&&row.name!==serverName&&disabledNames.has(row.name)&&
            (!row.runtimeStatus||row.runtimeStatus==='disabled')&&!row.serverInfo&&
            !Object.keys(row.tools||{}).length&&!row.resources?.length&&!row.resourceTemplates?.length)):[];
          const registration=rows.length===1&&rows[0];
          if(!registration||registration.name!==serverName||status.nextCursor||registration.httpOrigin&&registration.httpOrigin!==new URL(endpoint).origin)throw failure('无法确认临时会话仅使用官方 Figma MCP。');
          if(registration.authStatus!=='oAuth')throw failure('当前本机 Codex 的 Figma OAuth 授权不可用。','FIGMA_MCP_AUTH_REQUIRED',409);
          const tools=Object.values(registration.tools||{});
          const useTool=tools.find(tool=>tool?.name==='use_figma');
          if(object(useTool?.inputSchema?.properties))return operation({call,tools,useTool});
          await pause(750,undefined,{signal});
        }while(Date.now()<deadline);
        throw failure('官方 Figma MCP 尚未提供画布操作，请稍后重试。','FIGMA_MCP_NOT_READY',504);
      }),signal);
  }

  async function withFileSession({call,tools,tool,fileKey,description,args}){
    const properties=tool.inputSchema?.properties;
    if(!object(properties)||!Object.keys(args).every(key=>Object.hasOwn(properties,key)))throw failure('Figma MCP 工具的输入格式已变化。');
    if(Object.hasOwn(properties,'sessionId')&&tools.some(item=>item?.name==='create_session')){
      let session=sessions.get(fileKey);
      if(!session){
        const created=await call('create_session',{fileKey,description});
        if(!sessionIdPattern.test(created.sessionId||''))throw failure('Figma MCP 未返回可验证的文件会话。','FIGMA_MCP_INVALID_RESULT');
        session=created.sessionId;
        if(sessions.size>=32)sessions.delete(sessions.keys().next().value);
        sessions.set(fileKey,session);
      }
      args.sessionId=session;
    }
    if(tool.inputSchema.required?.some(key=>!Object.hasOwn(args,key)))throw failure('本机 Figma MCP 需要当前操作未提供的参数。');
    return args;
  }

  return {
    async use({fileKey,code,description,skillNames,beforeCall,signal}={}){
      if(typeof fileKey!=='string'||!serverId.test(fileKey)||typeof code!=='string'||!code.trim()||Buffer.byteLength(code)>1048576||typeof description!=='string'||!description.trim()||description.length>1000)throw failure('需要有效的 Figma 文件标识、操作脚本和说明。','FIGMA_MCP_INVALID_INPUT',400);
      const skills=typeof skillNames==='string'?skillNames.split(',').map(value=>value.trim()):skillNames;
      if(skills!==undefined&&(!Array.isArray(skills)||skills.some(value=>!['figma-use','figma-generate-design','figma-use-motion'].includes(value))))throw failure('Figma 操作的技能标识无效。','FIGMA_MCP_INVALID_INPUT',400);
      return runFigma(async({call,tools,useTool})=>{
        const properties=useTool.inputSchema.properties;
        const args={fileKey,code,description};
        if(skills?.length&&Object.hasOwn(properties,'skillNames'))args.skillNames=skills.join(',');
        await withFileSession({call,tools,tool:useTool,fileKey,description,args});
        if(signal?.aborted)throw aborted();
        await beforeCall?.();
        if(signal?.aborted)throw aborted();
        return call('use_figma',args);
      },signal);
    },
    async prepareAssetUpload({fileKey,nodeId,currentPageId,scaleMode,signal}={}){
      if(typeof fileKey!=='string'||!serverId.test(fileKey)||(!nodeId&&!currentPageId)||
        (nodeId!==undefined&&(!nodeId||normalizeFigmaNodeId(nodeId)!==nodeId))||
        (currentPageId!==undefined&&(!currentPageId||normalizeFigmaPageId(currentPageId)!==currentPageId))||
        (scaleMode!==undefined&&!['FILL','FIT','TILE'].includes(scaleMode))){
        throw failure('Figma 图片上传需要指定一个有效的图层或页面。','FIGMA_MCP_INVALID_INPUT',400);
      }
      return runFigma(async({call,tools})=>{
        const tool=tools.find(item=>item?.name==='upload_assets');
        if(!tool)throw failure('当前 Figma MCP 暂未开放图片写入。','FIGMA_MCP_UPLOAD_UNAVAILABLE',409);
        const args={fileKey,count:1,...(nodeId&&{nodeIds:[nodeId]}),...(currentPageId&&{currentPageId}),...(scaleMode&&{scaleMode})};
        await withFileSession({call,tools,tool,fileKey,args,description:'上传 Astrix 聊天中的图片到当前稿件'});
        signal?.throwIfAborted();
        return call('upload_assets',args);
      },signal);
    },
  };
}
