'use strict';

const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {app,BrowserWindow,session}=require('electron');
const {createWebCaptureRenderer}=require('../desktop/web-capture-renderer.cjs');

const profile=fs.mkdtempSync(path.join(os.tmpdir(),'astrix-capture-test-'));
app.setPath('userData',profile);
app.setPath('sessionData',profile);
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed',()=>{});
process.on('exit',()=>fs.rmSync(profile,{recursive:true,force:true}));

const flatten=nodes=>nodes.flatMap(node=>[node,...flatten(node.children||[])]);
const maxDepth=nodes=>Math.max(0,...nodes.map(node=>1+maxDepth(node.children||[])));

async function test(){
  const requests=[];
  const server=http.createServer((req,res)=>{requests.push(req.url);res.end('UNEXPECTED NETWORK');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const address='http://127.0.0.1:'+server.address().port;
    const capture=createWebCaptureRenderer({BrowserWindow,session});
    const page={
      url:address+'/story/index.html',
      width:1000,
      html:`<!doctype html><html lang="en"><head><title>Desktop capture fixture</title>
        <base href="https://invalid.example/">
        <link rel="stylesheet" href="./story.css"><link rel="stylesheet" href="https://invalid.example/global.css">
        <link rel="stylesheet" href="blob:${address}/bad">
        <link rel="preconnect" href="${address}"><link rel="dns-prefetch" href="example.invalid">
        <link rel="icon" href="${address}/favicon"><meta http-equiv="refresh" content="0; url=${address}/redirect">
        <script>document.body.textContent='UNEXPECTED SCRIPT'; fetch('${address}/script')</script>
        <style>body { margin:0; background:#e6f0ff } .only-narrow { display:none } @media(max-width:600px) {
          .only-narrow { display:block } }</style></head>
        <body class="article"><header>Heading</header><main id="tall">
        <section id="card" aria-label="Top card" style="position:relative;background:#8ce;border-radius:10px;width:400px;height:210px">
          <span style="position:absolute;left:30px;top:50px;font-size:20px;font-weight:600;color:#123">Layout proof</span>
          <span style="position:absolute;left:30px;top:85px;color:#456">Other text</span>
          <span class="only-narrow">Narrow</span>
          <div hidden>HIDDEN</div><img width="10" height="10" src="${address}/image" onerror="fetch('${address}/handler')">
          <iframe src="${address}/frame" srcdoc="<script>top.bad=1</script>"></iframe>
          <object data="${address}/object"></object><audio src="${address}/audio"></audio>
        </section></main></body></html>`,
    };
    const first=await capture(page);
    assert.equal(first.title,'Desktop capture fixture');
    assert.equal(first.width,1000);
    assert.equal(first.fill,'#e6f0ff');
    assert.deepEqual(first.stylesheetUrls,[address+'/story/story.css']);
    assert.ok(first.warnings.includes('部分样式表未加载'));
    const enhanced=await capture({...page,stylesheets:[{
      url:first.stylesheetUrls[0],
      css:`@import "${address}/import";body.article main{margin:24px 0 0 120px}
        #tall{min-height:1220px} #card{background-color:#325578!important;background-image:url("${address}/background")!important}
        </style><script>fetch('${address}/css-breakout')</script>`,
    }]});
    assert.ok(enhanced.height>=1220);
    const flat=flatten(enhanced.nodes);
    const card=flat.find(node=>node.name==='Top card');
    assert.equal(card.type,'FRAME');
    assert.equal(card.fill,'#325578');
    assert.equal(card.cornerRadius,10);
    assert.deepEqual({x:card.x,width:card.width,height:card.height},{x:0,width:400,height:210});
    assert.equal(flat.find(node=>node.name==='tall').x,120);
    const proof=card.children.find(node=>node.text==='Layout proof');
    assert.deepEqual({x:proof.x,fill:proof.fill,fontSize:proof.fontSize,fontWeight:proof.fontWeight},
      {x:30,fill:'#112233',fontSize:20,fontWeight:'semibold'});
    assert.ok(proof.y>=50&&proof.y<55);
    assert.ok(flat.some(node=>node.text==='Other text'));
    assert.ok(!flat.some(node=>['Narrow','HIDDEN','UNEXPECTED SCRIPT'].includes(node.text)));
    assert.ok(!enhanced.warnings.includes('部分样式表未加载'));
    assert.ok((flatten((await capture({...page,width:400})).nodes)).some(node=>node.text==='Narrow'));

    const many=await capture({...page,html:`<pre style="white-space:pre-wrap;overflow-wrap:anywhere">${'a'.repeat(2200)}</pre>`+ '<p>line</p>'.repeat(70)});
    const manyNodes=flatten(many.nodes);
    assert.equal(manyNodes.length,59);
    assert.ok(many.warnings.includes('已保留前 59 个可编辑图层'));
    assert.equal(manyNodes[0].text.length,2000);
    assert.equal(manyNodes[1].text.length,200);

    const nested='<div style="background:#ddd;padding:1px">'.repeat(10)+
      '<p style="white-space:pre-line;color:color(srgb 1 0 0)">Line one\nLine two</p>'+'</div>'.repeat(10);
    const deep=await capture({...page,html:nested});
    assert.equal(maxDepth(deep.nodes),7);
    assert.equal(flatten(deep.nodes).find(node=>node.text==='Line one\nLine two').fill,'#ff0000');
    const textHeavy=await capture({...page,html:`<pre style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px">${'a'.repeat(25100)}</pre>`});
    assert.equal(flatten(textHeavy.nodes).reduce((sum,node)=>sum+(node.text?.length||0),0),24000);
    assert.ok(textHeavy.warnings.includes('部分长文字因容量限制已截取'));
    assert.deepEqual(requests,[]);

    const controller=new AbortController();
    const pending=capture(page,{signal:controller.signal});
    await assert.rejects(capture(page),error=>error.status===409);
    controller.abort();
    await assert.rejects(pending,error=>error.name==='AbortError');
    assert.deepEqual(BrowserWindow.getAllWindows(),[]);
    assert.equal((await capture(page)).title,'Desktop capture fixture');
    assert.deepEqual(BrowserWindow.getAllWindows(),[]);
    await assert.rejects(capture({...page,url:'file:///private/forbidden.html'}),error=>error.status===400);
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
}

app.whenReady().then(test).then(()=>{
  console.log('Electron layout capture, stylesheet injection and isolation passed');
  app.quit();
},error=>{
  console.error(error);
  app.exit(1);
});
