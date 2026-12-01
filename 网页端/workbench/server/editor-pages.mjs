const css=`*{box-sizing:border-box}body{margin:0;font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#24262b;background:#f7f8fa}a{color:#6750cf}header{height:60px;padding:0 24px;display:flex;align-items:center;gap:24px;background:white;border-bottom:1px solid #e6e7eb}header a{text-decoration:none}main{max-width:1400px;margin:24px auto;padding:24px;background:white;border:1px solid #e5e7ed;border-radius:14px}h1{font-size:23px;margin:0 0 12px}p{color:#69707d;line-height:1.7}input,textarea{width:100%;padding:10px;border:1px solid #d9dde5;border-radius:8px;font:inherit;background:#fff}button{padding:9px 16px;border:0;border-radius:7px;background:#7863df;color:white;cursor:pointer;font:inherit}button.secondary{background:#f0eef8;color:#6654b1}.toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:14px 0}.toolbar button{font-size:12px;padding:7px 10px}.crumb{font-size:12px;overflow-wrap:anywhere}#status{white-space:pre-wrap;color:#6860ad;line-height:1.7;margin:12px 0}`;
const header='<header><a href="/home"><strong>Astrix</strong> 本地工作台</a><a href="/__local/projects">项目与会话</a><a href="/__local/editor">文件编辑</a><a href="/__local/settings">本地设置</a></header>';
const sharedScript=`async function request(url,method='GET',body){const r=await fetch(url,{method,headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});const value=await r.json();if(!r.ok)throw new Error(value.error||'操作失败');return value}const status=document.getElementById('status');function fail(e){status.textContent=e.message}`;

export function editorPage(embedded=false){return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Astrix 本地文件</title><style>${css}.layout{display:grid;grid-template-columns:200px minmax(0,1fr);gap:18px}.file{display:block;width:100%;background:none;color:#555;text-align:left;padding:8px}.file:hover{background:#f2effb}textarea{height:58vh;font:13px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;tab-size:2}.row{display:flex;gap:10px;margin-top:18px}#undo{display:none}${embedded?'header{display:none}main{margin:0;max-width:none;padding:18px;border:0;border-radius:0}h1{font-size:18px}.layout{grid-template-columns:150px minmax(0,1fr)}textarea{height:calc(100vh - 255px)}':''}</style>${header}<main><h1 id="project-title">项目文件</h1><p class="crumb" id="workspace"></p><div class="toolbar"><button class="secondary" id="new-folder">新建文件夹</button><button class="secondary" id="rename">重命名</button><button class="secondary" id="delete">移到回收站</button><button class="secondary" id="undo">撤销删除</button><button class="secondary" id="import-files">导入文本文件</button><button class="secondary" id="import-package">导入文本包</button><button class="secondary" id="export">导出文本包</button></div><input id="files-input" type="file" multiple hidden><input id="package-input" type="file" accept="application/json,.json" hidden><div class="layout"><aside><button class="secondary" id="up">上一级</button><p class="crumb" id="dir"></p><div id="files"></div></aside><section><input id="path" placeholder="README.md 或 src/new-file.js"><textarea id="content" spellcheck="false"></textarea><div class="row"><button id="save">保存文件</button><button class="secondary" id="new">新建文件</button></div><div id="status" role="status"></div></section></div></main><script>
${sharedScript}
let directory='.',selection='',context=null,trashId=null,dirty=false;const pathInput=document.getElementById('path'),content=document.getElementById('content');
async function load(path='.'){directory=path;document.getElementById('dir').textContent=path;const data=await request('/__local/files?path='+encodeURIComponent(path));const container=document.getElementById('files');container.replaceChildren();for(const item of data){const b=document.createElement('button');b.className='file';b.textContent=(item.directory?'▸ ':'')+item.name;b.onclick=()=>{selection=item.path;item.directory?load(item.path).catch(fail):read(item.path).catch(fail)};container.appendChild(b)}return data}
async function read(path){if(dirty&&!confirm('当前文件有未保存的修改，继续打开其他文件？'))return;const d=await request('/__local/file?path='+encodeURIComponent(path));pathInput.value=d.path;selection=d.path;content.value=d.content;dirty=false;status.textContent=''}
async function sync(){const next=await request('/__local/editor-context');document.getElementById('workspace').textContent=next.workspace;document.getElementById('project-title').textContent=next.project?.projectName||'项目文件';if(context&&next.workspace!==context.workspace){if(dirty){status.textContent='工作区已切换，请先复制未保存的内容，再刷新页面。';return}directory='.';selection='';pathInput.value='';content.value='';}const changed=!context||context.workspace!==next.workspace;context=next;if(changed){const items=await load();if(items.some(item=>item.name==='README.md'))await read('README.md')}}
content.oninput=()=>dirty=true;
document.getElementById('save').onclick=async()=>{try{const latest=await request('/__local/editor-context');if(context&&latest.workspace!==context.workspace)throw new Error('工作区已切换，请先复制未保存内容，再刷新页面');const d=await request('/__local/file','PUT',{path:pathInput.value,content:content.value});dirty=false;selection=d.path;status.textContent='文件已保存';await load(directory)}catch(e){fail(e)}};
document.getElementById('new').onclick=()=>{if(dirty&&!confirm('当前文件有未保存的修改，继续新建？'))return;selection='';pathInput.value=directory==='.'?'':directory+'/';content.value='';dirty=false;pathInput.focus()};
document.getElementById('new-folder').onclick=async()=>{const name=prompt('新文件夹路径',directory==='.'?'':directory+'/');if(!name)return;try{await request('/__local/directory','POST',{path:name});await load(directory);status.textContent='文件夹已创建'}catch(e){fail(e)}};
document.getElementById('rename').onclick=async()=>{const oldPath=selection||pathInput.value;if(!oldPath)return;const name=prompt('新的相对路径',oldPath);if(!name||name===oldPath)return;try{const d=await request('/__local/file/rename','POST',{path:oldPath,newPath:name});if(pathInput.value===oldPath)pathInput.value=d.path;selection=d.path;await load('.');status.textContent='已重命名'}catch(e){fail(e)}};
document.getElementById('delete').onclick=async()=>{const file=selection||pathInput.value;if(!file||!confirm('将“'+file+'”移到本地回收站？'))return;try{const d=await request('/__local/file?path='+encodeURIComponent(file),'DELETE');trashId=d.trashId;document.getElementById('undo').style.display='inline-block';if(pathInput.value===file){pathInput.value='';content.value='';dirty=false}selection='';await load('.');status.textContent='已移到回收站，可以撤销本次删除'}catch(e){fail(e)}};
document.getElementById('undo').onclick=async()=>{try{await request('/__local/file/restore','POST',{trashId});trashId=null;document.getElementById('undo').style.display='none';await load('.');status.textContent='已恢复文件'}catch(e){fail(e)}};
async function importFiles(files){const result=await request('/__local/project/import','POST',{files});await load('.');status.textContent='已导入 '+result.files.length+' 个文本文件；已有文件保持原样'}
document.getElementById('import-files').onclick=()=>document.getElementById('files-input').click();
document.getElementById('files-input').onchange=async e=>{try{const files=[];for(const file of e.target.files){const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());if(text.includes(String.fromCharCode(0)))throw new Error('请选择 UTF-8 文本文件');files.push({path:(directory==='.'?'':directory+'/')+file.name,content:text})}if(files.length)await importFiles(files)}catch(e){fail(e)}finally{e.target.value=''}};
document.getElementById('import-package').onclick=()=>document.getElementById('package-input').click();
document.getElementById('package-input').onchange=async e=>{try{const file=e.target.files[0];if(file)await importFiles(JSON.parse(await file.text()).files)}catch(e){fail(e)}finally{e.target.value=''}};
document.getElementById('export').onclick=async()=>{try{const data=await request('/__local/project/export');const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='astrix-project.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);status.textContent='已导出 '+data.files.length+' 个文本文件'+(data.skipped.length?'，跳过 '+data.skipped.length+' 项':'')}catch(e){fail(e)}};
document.getElementById('up').onclick=()=>load(directory.split('/').slice(0,-1).join('/')||'.').catch(fail);sync().catch(fail);setInterval(()=>{if(!dirty)sync().catch(()=>{})},1500);
</script></html>`;}

export function projectsPage(){return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Astrix 项目与会话</title><style>${css}
main{max-width:900px}.recent-controls{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.recent-controls input{width:min(100%,320px)}.actions{display:flex;gap:8px;flex-wrap:wrap}.actions button{padding:7px 12px}
.recent-controls button[aria-pressed=true]{background:#7863df;color:white}.day{padding-top:20px}.day h2{font-size:14px;color:#69707d;margin:0 0 8px}
.project{border-top:1px solid #e5e7ed;padding:16px 0}.project h3{font-size:17px;margin:0}.project p{margin:5px 0 10px}
.session{display:flex;align-items:center;gap:10px;margin-top:10px;padding:10px;background:#f7f8fc;border-radius:8px;flex-wrap:wrap}
.session-label{flex:1;min-width:min(100%,180px);overflow-wrap:anywhere}.session-label small{display:block;color:#69707d;margin-top:4px}
button:disabled{opacity:.55;cursor:wait}@media(max-width:700px){main{margin:12px}header{gap:12px;flex-wrap:wrap;height:auto;min-height:60px;padding:12px}}
</style>${header}<main><h1>项目与会话</h1><div class="recent-controls">
<div class="actions" role="group" aria-label="记录类型"><button type="button" class="secondary" data-recent-filter="projects" aria-pressed="true">所有项目</button><button type="button" class="secondary" data-recent-filter="design" aria-pressed="false">设计项目</button><button type="button" class="secondary" data-recent-filter="conversations" aria-pressed="false">对话记录</button></div>
<input id="recent-search" type="search" aria-label="搜索项目或对话" placeholder="搜索项目或对话">
</div><div id="status" role="status">正在读取记录…</div><div id="projects"></div></main><script>
${sharedScript}
const container=document.getElementById('projects');
const search=document.getElementById('recent-search');
const filters=document.querySelectorAll('[data-recent-filter]');
const dayFormat=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long',day:'numeric'});
let records=[],filter='projects',loadVersion=0;

function make(tag,text,className){
  const element=document.createElement(tag);
  if(text)element.textContent=text;
  if(className)element.className=className;
  return element;
}
function button(label,action){
  const element=make('button',label,'secondary');
  element.type='button';
  element.onclick=async()=>{
    element.disabled=true;
    try{await action();}catch(error){fail(error);}finally{element.disabled=false;}
  };
  return element;
}
function timestamp(record){
  for(const value of [record.latestUpdateAt,record.updatedAt,record.time?.updated,record.createdAt,record.time?.created]){
    const time=typeof value==='number'?value:typeof value==='string'?Date.parse(value):NaN;
    if(time>0&&Number.isFinite(new Date(time).getTime()))return time;
  }
  return 0;
}
function openWorkbench(project,session){
  const query=new URLSearchParams({id:project.id});
  if(session)query.set('sessionId',session.id);
  query.set('mode',project.mode||'spark');
  location.href='/aicode-v2?'+query;
}
function sessionRow(project,session,showProject){
  const row=make('div','','session');
  const label=make('div',session.title||'未命名会话','session-label');
  if(showProject)label.append(make('small',project.projectName));
  const id=encodeURIComponent(session.id);
  row.append(label,button('打开',()=>openWorkbench(project,session)),button('重命名',async()=>{
    const title=prompt('会话名称',session.title||'');
    if(title===null)return;
    await request('/devops-api/session/v2/update?sessionId='+id,'POST',{title});
    await load();
    status.textContent='会话已重命名';
  }),button('删除',async()=>{
    if(!confirm('删除这段会话及聊天历史？'))return;
    await request('/devops-api/session/v2/delete?sessionId='+id,'DELETE');
    await load();
    status.textContent='会话已删除';
  }));
  return row;
}
function projectRow(project,sessions){
  const row=make('section','','project');
  const actions=make('div','','actions');
  const id=encodeURIComponent(project.id);
  actions.append(button('打开项目',async()=>{
    await request('/devops-api/project/v2/info?projectId='+id);
    openWorkbench(project);
  }),button('重命名项目',async()=>{
    const name=prompt('项目名称',project.projectName);
    if(name===null)return;
    await request('/devops-api/project/v2/update?projectId='+id,'POST',{projectName:name});
    await load();
    status.textContent='项目已重命名';
  }),button('删除项目记录',async()=>{
    if(!confirm('删除项目记录与聊天历史？项目文件将保留。'))return;
    await request('/devops-api/project/v2/delete?projectId='+id,'DELETE');
    await load();
    status.textContent='项目记录已删除，文件已保留';
  }));
  row.append(make('h3',project.projectName),make('p',project.projectPath,'crumb'),actions);
  for(const session of sessions)row.append(sessionRow(project,session,false));
  return row;
}

function render(){
  const query=search.value.trim().toLowerCase();
  const items=[];
  for(const {project,sessions} of records){
    const matchesProject=project.projectName.toLowerCase().includes(query);
    if(filter==='conversations'){
      for(const session of sessions){
        if(matchesProject||(session.title||'未命名会话').toLowerCase().includes(query)){
          items.push({project,session,time:timestamp(session)});
        }
      }
    }else if(filter==='design'){
      if(project.mode!=='code'&&matchesProject)items.push({project,sessions:[],time:timestamp(project)});
    }else{
      const matches=matchesProject?sessions:sessions.filter(session=>(session.title||'未命名会话').toLowerCase().includes(query));
      if(matchesProject||matches.length)items.push({project,sessions:matches,time:timestamp(project)});
    }
  }
  container.replaceChildren();
  if(!items.length){
    container.textContent=query?'没有匹配的记录。':filter==='conversations'?'还没有对话记录。':filter==='design'?'还没有设计项目。':'还没有本地项目，回到工作台创建一个项目。';
    return;
  }
  let currentDay,group;
  for(const item of items.sort((a,b)=>b.time-a.time)){
    const day=item.time?dayFormat.format(item.time):'日期未知';
    if(day!==currentDay){
      currentDay=day;
      group=make('section','','day');
      group.append(make('h2',day));
      container.append(group);
    }
    group.append(item.session?sessionRow(item.project,item.session,true):projectRow(item.project,item.sessions));
  }
}
async function load(){
  const version=++loadVersion;
  const [projects,sessions]=await Promise.all([request('/devops-api/project/v2/list'),request('/devops-api/session/list')]);
  if(version!==loadVersion)return;
  const grouped=new Map(projects.map(project=>[String(project.id),{project,sessions:[]}]));
  for(const session of sessions)grouped.get(String(session.projectId))?.sessions.push(session);
  records=[...grouped.values()];
  for(const record of records)record.sessions.sort((a,b)=>timestamp(b)-timestamp(a));
  status.textContent='';
  render();
}
search.oninput=render;
for(const option of filters){
  option.onclick=()=>{
    filter=option.dataset.recentFilter;
    for(const item of filters)item.setAttribute('aria-pressed',String(item===option));
    render();
  };
}
load().catch(fail);
</script></html>`;}
