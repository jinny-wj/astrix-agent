import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {projectsPage} from '../../../网页端/workbench/server/editor-pages.mjs';
import {createM0Api} from '../../../网页端/workbench/server/m0-api.mjs';

class Element{
  #text='';
  children=[];
  attributes={};
  dataset={};
  value='';
  constructor(tag){this.tag=tag;}
  get textContent(){return this.#text+this.children.map(child=>child.textContent).join('');}
  set textContent(value){this.#text=value;this.children=[];}
  append(...children){this.children.push(...children);}
  replaceChildren(){this.#text='';this.children=[];}
  setAttribute(name,value){this.attributes[name]=value;}
}

async function fixture(t){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-project-page-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const options={dataDir:path.join(directory,'data'),workspaceRoot:directory};
  const seed=createM0Api(options);
  const design=seed.createProject({projectName:'Design 春季',mode:'spark'});
  const code=seed.createProject({projectName:'Code 工具箱',mode:'code'});
  const designSession=seed.createSession({projectId:design.id,title:'设计复核'});
  const codeSession=seed.createSession({projectId:code.id,title:'接口核对'});
  Object.assign(seed.findProject(design.id),{latestUpdateAt:new Date(2026,10,13,12).getTime()});
  Object.assign(seed.findProject(code.id),{latestUpdateAt:new Date(2026,10,12,12).toISOString()});
  Object.assign(seed.findSession(designSession.id),{latestUpdateAt:new Date(2026,10,11,12).toISOString()});
  Object.assign(seed.findSession(codeSession.id),{latestUpdateAt:new Date(2026,10,14,12).getTime()});
  seed.save();
  const api=createM0Api(options);
  const projects=new Element('div'),search=new Element('input'),status=new Element('div');
  const elements={projects,'recent-search':search,status};
  const filters=Object.fromEntries(['projects','design','conversations'].map(key=>[key,new Element('button')]));
  for(const [key,button] of Object.entries(filters))button.dataset.recentFilter=key;
  const requests=[],answers=[],location={href:''};
  const document={
    getElementById:id=>elements[id],querySelectorAll:()=>Object.values(filters),
    createElement:tag=>new Element(tag),
  };
  async function fetch(url,{method,body}){
    requests.push({url,method});
    let statusCode,content;
    const response={writeHead(code){statusCode=code;},end(text){content=text;}};
    assert.equal(await api.handle({method},response,new URL(url,'http://localhost'),body&&JSON.parse(body)),true);
    return new Response(content,{status:statusCode});
  }
  const script=projectsPage().match(/<script>([\s\S]+)<\/script>/)[1];
  await vm.runInNewContext(script,{document,location,URLSearchParams,fetch,prompt:()=>answers.shift(),confirm:()=>true});
  return {api,design,code,designSession,codeSession,projects,search,status,filters,requests,answers,location};
}

function rowNames(container){
  return container.children.flatMap(group=>group.children.slice(1).map(row=>row.children[0].textContent));
}
function findButton(container,label){
  for(const child of container.children){
    if(child.tag==='button'&&child.textContent===label)return child;
    const match=findButton(child,label);
    if(match)return match;
  }
}

test('recent projects use saved dates, search titles and filter design and discussion records independently',async t=>{
  const {projects,search,filters,requests}=await fixture(t);
  assert.deepEqual(requests.map(({url})=>url),['/devops-api/project/v2/list','/devops-api/session/list']);
  assert.deepEqual(rowNames(projects),['Design 春季','Code 工具箱']);
  assert.deepEqual(projects.children.map(group=>group.children[0].textContent),['2026年11月13日','2026年11月12日']);

  search.value=' 接口 ';
  search.oninput();
  assert.deepEqual(rowNames(projects),['Code 工具箱']);
  assert.match(projects.textContent,/接口核对/);
  assert.doesNotMatch(projects.textContent,/设计复核/);

  search.value='';
  filters.design.onclick();
  assert.deepEqual(rowNames(projects),['Design 春季']);
  assert.doesNotMatch(projects.textContent,/设计复核/);
  assert.equal(filters.design.attributes['aria-pressed'],'true');

  filters.conversations.onclick();
  assert.deepEqual(rowNames(projects),['接口核对Code 工具箱','设计复核Design 春季']);
  assert.deepEqual(projects.children.map(group=>group.children[0].textContent),['2026年11月14日','2026年11月11日']);
  search.value=' design ';
  search.oninput();
  assert.deepEqual(rowNames(projects),['设计复核Design 春季']);
  search.value='不存在';
  search.oninput();
  assert.equal(projects.textContent,'没有匹配的记录。');
  assert.equal(requests.length,2,'client-side search and filters do not reload project data');
});

test('project and conversation actions still open, rename and remove real local records',async t=>{
  const {api,design,designSession,projects,filters,search,status,answers,location}=await fixture(t);
  filters.design.onclick();
  await findButton(projects,'打开项目').onclick();
  assert.equal(location.href,'/aicode-v2?id='+design.id+'&mode=spark');
  assert.equal(api.editorContext().project.id,design.id);
  answers.push('更新后的设计');
  await findButton(projects,'重命名项目').onclick();
  assert.equal(api.findProject(design.id).projectName,'更新后的设计');

  filters.conversations.onclick();
  search.value='设计复核';search.oninput();
  await findButton(projects,'打开').onclick();
  assert.equal(location.href,'/aicode-v2?id='+design.id+'&sessionId='+designSession.id+'&mode=spark');
  answers.push('新版复核');
  await findButton(projects,'重命名').onclick();
  assert.equal(status.textContent,'会话已重命名');
  assert.equal(api.findSession(designSession.id).title,'新版复核');
  assert.equal(search.value,'设计复核','the current search survives a successful rename');
  search.value='新版复核';search.oninput();
  await findButton(projects,'删除').onclick();
  assert.equal(api.findSession(designSession.id),undefined);

  search.value='';filters.design.onclick();
  await findButton(projects,'删除项目记录').onclick();
  assert.equal(api.findProject(design.id),undefined);
  assert.match(await fs.readFile(path.join(design.projectPath,'README.md'),'utf8'),/Design 春季/);
});
