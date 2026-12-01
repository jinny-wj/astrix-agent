'use strict';

const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const http=require('node:http');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {app,BrowserWindow,nativeImage,session}=require('electron');
const {createWebCaptureRenderer}=require('../desktop/web-capture-renderer.cjs');

const profile=fs.mkdtempSync(path.join(os.tmpdir(),'astrix-capture-test-'));
app.setPath('userData',profile);
app.setPath('sessionData',profile);
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed',()=>{});
process.on('exit',()=>fs.rmSync(profile,{recursive:true,force:true}));

const flatten=nodes=>nodes.flatMap(node=>[node,...flatten(node.children||[])]);
const maxDepth=nodes=>Math.max(0,...nodes.map(node=>1+maxDepth(node.children||[])));

function fixtureImage(url,format){
  const width=12,height=8;
  const image=nativeImage.createFromBitmap(Buffer.alloc(width*height*4,255),{width,height});
  const bytes=format==='jpeg'?image.toJPEG(90):image.toPNG();
  return {url,id:createHash('sha256').update(bytes).digest('hex'),contentType:'image/'+format,width,height,base64:bytes.toString('base64')};
}

async function testAnimatedGif(capture,page,address){
  // A 6 by 4 GIF with different colors and delays in its two frames.
  const bytes=Buffer.from('R0lGODlhBgAEAIEAAMMfFgAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCQABACwAAAAABgAEAAAIDAADABhIsKDBgwMDAgAh+QQJEwABACwAAAAABgAEAIEeeNwAAAAAAAAAAAAIDAADABhIsKDBgwMDAgA7','base64');
  const asset=source=>({url:address+'/animation.gif',id:createHash('sha256').update(source).digest('hex'),
    contentType:'image/gif',width:6,height:4,base64:source.toString('base64')});
  const gif=asset(bytes),animatedPage={...page,width:600,html:`<style>
    img{object-fit:contain} #gif-bg{width:150px;height:100px;background:url(/animation.gif) center/contain no-repeat}
  </style><img alt="Animated foreground" width="60" height="40" src="/animation.gif">
  <div id="gif-bg"></div>
  <picture><source media="(min-width:500px)" type="image/gif" srcset="/animation.gif 2x">
    <img alt="Animated responsive" src="/gif-fallback.png"></picture>`};
  assert.deepEqual((await capture(animatedPage)).imageUrls,[gif.url,address+'/gif-fallback.png']);
  await assert.rejects(capture({...animatedPage,images:[gif]}),/未启用 GIF/);
  const measured=await capture({...animatedPage,includeGif:true,images:[gif]});
  assert.deepEqual(measured.imageUrls,[gif.url]);
  assert.deepEqual(flatten(measured.nodes).filter(node=>node.imageId).map(({name,imageId,width,height})=>[name,imageId,width,height]),[
    ['Animated foreground',gif.id,60,40],
    ['gif-bg 背景图片',gif.id,150,100],
    ['Animated responsive',gif.id,3,2],
  ]);
  assert.equal(measured.convertedImages,undefined);

  const graphicsControl=Buffer.from([0x21,0xf9,0x04]);
  const first=bytes.indexOf(graphicsControl),second=bytes.lastIndexOf(graphicsControl);
  assert.ok(first>=0&&second>first);
  const frame=bytes.subarray(first,second);
  const excessiveFrames=Buffer.concat([bytes.subarray(0,first),...Array(241).fill(frame),Buffer.from([0x3b])]);
  for(const malformed of [bytes.subarray(0,-1),excessiveFrames]){
    await assert.rejects(capture({...animatedPage,includeGif:true,images:[asset(malformed)]}),/校验失败/);
  }
  const excessiveBytes=Buffer.concat([bytes,Buffer.alloc(512*1024+1-bytes.length)]);
  await assert.rejects(capture({...animatedPage,includeGif:true,images:[asset(excessiveBytes)]}),error=>error.status===413);
}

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
    assert.deepEqual(first.imageUrls,[address+'/image']);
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

    const png=fixtureImage(address+'/hero.png','png'),jpeg=fixtureImage(address+'/thumb.jpg','jpeg');
    const cssData='data:image/png;base64,'+png.base64;
    const imagePage={url:page.url,width:1000,html:`<!doctype html><base href="https://ignored.invalid/images/">
      <style>body{margin:0} main{width:500px;height:300px;position:relative}
        img{position:absolute;display:block} .warning{left:180px;width:120px;height:60px;object-fit:cover}
        #contain{left:19px;top:23px;width:100px;height:74px;padding:5px 9px 11px 7px;border:2px solid;object-fit:contain}
        #cover{left:35px;top:124px;width:80px;height:40px;object-fit:cover;border-radius:6px}
        #natural{left:45px;top:186px}
        .anim{animation: move 8s linear infinite}@keyframes move {to {transform: translateX(12px)}}
        .marker{position:absolute;top:248px} .pseudo{--raw:u\\72l("${cssData}")}
        .pseudo::before{content:var(--raw);display:block}
      </style><main>
        <img id="contain" alt="Contain" src="../hero.png#paint">
        <img id="cover" alt="Cover" src="/hero.png">
        <img id="natural" alt="Natural" src="/thumb.jpg" width="60">
        <img class="warning" alt="Noncenter" src="/hero.png" style="object-position:left top">
        <img class="warning" alt="Warp" src="/hero.png" style="transform:scaleX(2)">
        <img class="warning anim" alt="Animated" src="/hero.png">
        <img class="warning" alt="Stretched" src="/hero.png" style="object-fit:fill">
        <img class="warning" alt="Srcset" src="/ignored.png" srcset="/ignored2.png 200w" sizes="auto">
        <picture><source srcset="file:///private/ignored.png"><img class="warning" alt="Picture" src="/ignored.png"></picture>
        <img class="warning" alt="Data" src="${cssData}" onload="fetch('/event')">
        <img class="warning" alt="Foreign" src="http://localhost:${server.address().port}/foreign.png">
        <img style="display:none" alt="Hidden" src="/hidden.png">
        <div class="marker pseudo" style="left:20px">Pseudo CSS blocked</div>
        <div class="marker" style="left:200px">Reference text</div>
      </main>`};
    const imageProbe=await capture(imagePage);
    assert.deepEqual(imageProbe.imageUrls,[png.url,jpeg.url]);
    assert.ok(!flatten(imageProbe.nodes).some(node=>node.imageId));
    const offlineImages=await capture({...imagePage,images:[png,jpeg]});
    const imageNodes=flatten(offlineImages.nodes);
    assert.deepEqual(imageNodes.filter(node=>node.imageId).map(
      ({type,name,x,y,width,height,imageId,imageScaleMode,cornerRadius})=>[type,name,x,y,width,height,imageId,imageScaleMode,cornerRadius]),[
      ['RECTANGLE','Contain',28,30,100,74,png.id,'FIT',undefined],
      ['RECTANGLE','Cover',35,124,80,40,png.id,'FILL',6],
      ['RECTANGLE','Natural',45,186,60,40,jpeg.id,'FIT',undefined],
    ]);
    assert.equal(imageNodes.find(node=>node.text==='Pseudo CSS blocked').y,imageNodes.find(node=>node.text==='Reference text').y);
    for(const warning of ['无法精确重建的响应式图片未纳入捕获','地址不受支持的网页图片未纳入捕获','包含动画或 CSS 变形的图片未纳入捕获',
      '非居中定位的图片未纳入捕获','拉伸填充的图片未纳入捕获'])
      assert.ok(offlineImages.warnings.includes(warning),warning);
    assert.ok(!offlineImages.warnings.includes('部分网页图片未加载'));
    await assert.rejects(capture({...imagePage,images:[{...png,id:'0'.repeat(64)}]}),/校验失败/);
    await assert.rejects(capture({...imagePage,images:[{...png,width:13}]}),/校验失败/);
    await assert.rejects(capture({...imagePage,images:[{...jpeg,contentType:'image/png'}]}),/校验失败/);
    await assert.rejects(capture({...imagePage,images:[{...jpeg,url:'https://elsewhere.invalid:8443/image.png'}]}),/地址与当前捕获不兼容/);
    const pngBytes=Buffer.from(png.base64,'base64');
    const animationChunk=Buffer.alloc(12);
    animationChunk.write('acTL',4,'ascii');
    const animatedBytes=Buffer.concat([pngBytes.subarray(0,33),animationChunk,pngBytes.subarray(33)]);
    const animated={...png,base64:animatedBytes.toString('base64'),
      id:createHash('sha256').update(animatedBytes).digest('hex')};
    await assert.rejects(capture({...imagePage,images:[animated]}),/包含动画/);

    // Declared decompressed sizes are checked before anything reaches Chromium.
    pngBytes.writeUInt32BE(4096,16);
    pngBytes.writeUInt32BE(4096,20);
    const fullPixelBudget={...png,width:4096,height:4096,base64:pngBytes.toString('base64'),
      id:createHash('sha256').update(pngBytes).digest('hex')};
    await assert.rejects(capture({...imagePage,images:[fullPixelBudget,jpeg]}),error=>error.status===413);
    const urlsLimited=await capture({...imagePage,html:Array.from({length:6},(_,i)=>`<img src="/image-${i}.png" width="14" height="14">`).join('')});
    assert.deepEqual(urlsLimited.imageUrls,Array.from({length:4},(_,i)=>address+`/image-${i}.png`));
    assert.ok(urlsLimited.warnings.includes('仅捕获前 4 张网页图片'));

    const cdn=fixtureImage('https://assets.example.test/feature.png','png');
    const relocated=fixtureImage(address+'/theme/contain.jpg','jpeg');
    const selectedPicture=fixtureImage(address+'/wide.png','png');
    const backgrounds={url:page.url,width:1000,html:`<!doctype html><style>
      body {margin:0} #featured {position:relative;margin-left:30px;width:320px;height:160px;
        background:#eef2ff url("${cdn.url}#hero") center / cover no-repeat;border-radius:8px}
      #featured h1 {position:absolute;top:10px;left:11px;margin:0}
      .overridden {background:url("/unused.png") center / cover no-repeat; width:80px; height:60px}
      #override {background-image:none}
      #noncenter {background:url("/unsupported.png") left top / cover no-repeat;width:80px;height:60px}
      #round {background:url("/round.png") center / cover round;width:80px;height:60px}
      #gradient {background:linear-gradient(white,black);height:20px}
      #inline {width:100px;height:48px}
      </style><link rel="stylesheet" href="/story/card.css">
      <section id="featured"><h1>Editable title</h1></section><div id="inline"></div><div id="positioned"></div>
      <div class="overridden" id="override"></div><div id="noncenter"></div><div id="round"></div><div id="gradient"></div>
      <picture><source media="(max-width: 600px)" srcset="/narrow.png"><source media="(min-width: 601px)" type="image/png" srcset="/wide.png 1x">
      <img width="18" height="12" alt="Picture media" src="/fallback.png"></picture>
      <img width="12" height="8" alt="Single source" srcset="/wide.png" src="/fallback.png">`,stylesheets:[{
      url:address+'/story/card.css',baseUrl:address+'/theme/redirected/card.css',
      css:`#inline{background: url('../contain.jpg') center / contain no-repeat}
        #positioned {box-sizing:border-box;width:140px;height:70px;padding:5px;border:2px solid transparent;
          background:url('../contain.jpg') center / contain no-repeat content-box content-box}`,
    }]};
    const backgroundProbe=await capture(backgrounds);
    assert.deepEqual(backgroundProbe.imageUrls,[cdn.url,relocated.url,selectedPicture.url]);
    const backgroundResult=await capture({...backgrounds,images:[cdn,relocated,selectedPicture]});
    const bgNodes=flatten(backgroundResult.nodes);
    const group=bgNodes.find(node=>node.name==='featured');
    assert.equal(group.type,'FRAME');
    assert.equal(group.fill,'#eef2ff');
    assert.deepEqual(group.children.map(node=>node.name),['featured 背景图片','Editable title']);
    assert.deepEqual(group.children[0],{type:'RECTANGLE',name:'featured 背景图片',x:0,y:0,width:320,height:160,
      cornerRadius:8,imageId:cdn.id,imageScaleMode:'FILL'});
    assert.deepEqual(bgNodes.filter(node=>node.imageId===relocated.id).map(({name,width,height,imageScaleMode})=>[name,width,height,imageScaleMode]),[
      ['inline 背景图片',100,48,'FIT'],['positioned 背景图片',126,56,'FIT'],
    ]);
    assert.ok(bgNodes.some(node=>node.name==='Picture media'&&node.imageId===selectedPicture.id));
    assert.ok(bgNodes.some(node=>node.name==='Single source'&&node.imageId===selectedPicture.id));
    for(const warning of ['渐变和背景图片未重建','部分背景图片因定位、平铺、裁剪或样式效果未导入'])
      assert.ok(backgroundResult.warnings.includes(warning),warning);
    const narrow=await capture({...backgrounds,width:400});
    assert.deepEqual(narrow.imageUrls,[cdn.url,relocated.url,address+'/narrow.png',selectedPicture.url]);
    const small=fixtureImage(address+'/catalog/small,variant.png','png'),large=fixtureImage(address+'/catalog/large.png','png');
    const retina=fixtureImage(address+'/density.png','png');
    const responsivePage={url:page.url,width:800,html:`<!doctype html><style>body{margin:0}img{display:block;object-fit:contain}</style>
      <img alt="Responsive slots" width="96" height="64" src="/fallback.png"
        srcset="/catalog/small,variant.png 64w,/catalog/large.png 512w" sizes="(max-width: 499px) 20px, 320px">
      <picture><source media="(min-width: 500px)" type="image/not-supported" srcset="/unsupported.png">
        <source media="(min-width: 500px)" type="image/webp" srcset="/wide.webp 1x, /wide-retina.webp 1.01x">
        <source media="(max-width: 499px)" type="image/png" srcset="/compact.png">
        <img width="96" height="64" alt="Media choice" src="/picture-fallback.png"></picture>
      <picture><source type="image/png" srcset="/density.png 2x"><img alt="Intrinsic 2x" src="/density-fallback.png"></picture>
      <picture><source type="image/png" srcset="file:///private/blocked.png"><img alt="Blocked choice" src="/blocked-fallback.png"></picture>`};
    const wideProbe=await capture(responsivePage);
    assert.equal(wideProbe.imageUrls[0],large.url);
    assert.ok([address+'/wide.webp',address+'/wide-retina.webp'].includes(wideProbe.imageUrls[1]));
    assert.deepEqual(wideProbe.imageUrls.slice(2),[retina.url]);
    const narrowProbe=await capture({...responsivePage,width:400});
    assert.deepEqual(narrowProbe.imageUrls,[small.url,address+'/compact.png',retina.url]);
    assert.ok(narrowProbe.warnings.includes('无法精确重建的响应式图片未纳入捕获'));
    const finalResponsive=flatten((await capture({...responsivePage,width:400,images:[small,retina]})).nodes);
    assert.deepEqual(finalResponsive.filter(node=>node.imageId).map(({name,width,height})=>[name,width,height]),[
      ['Responsive slots',96,64],['Intrinsic 2x',6,4],
    ]);
    const vectorURL=address+'/art.svg',badVectorURL=address+'/doctype.svg';
    const vectorSource=`<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 24" width="36" height="24">
      <path d="M0 0 L36 0 L36 24 Z" fill="#334455"/><rect x="1" y="2" width="9" height="6" stroke="#ff9900" stroke-width="2"/>
      <circle cx="15" cy="10" r="3" fill="#fe01ab" visibility="hidden"/>
      </svg>`;
    const vectorPage={url:page.url,width:1000,html:`<!doctype html><style>
      body{margin:0} .glyph { color:#123456;display:block }
      #cover-vector { width:96px; height:60px; object-fit:cover;display:block }
      #contain-vector { width:100px; height:60px; object-fit:contain;display:block }
      </style><main>
      <svg class="glyph" aria-label="Inline vector" width="120" height="80" viewBox="0 0 30 20" onload="fetch('${address}/svg-event')">
        <defs><linearGradient id="unused"/></defs><script>fetch('${address}/svg-script')</script>
        <g transform="translate(2 3)" fill="currentColor"><path d="M0 0 L10 0 L5 10 Z"/>
          <circle cx="17" cy="8" r="4" style="fill:#77bbdd;opacity:.6"/>
          <rect display="none" width="8" height="8" fill="#fe01ab"/></g></svg>
      <svg aria-label="Invalid gradient" width="20" height="20" viewBox="0 0 20 20"><rect width="20" height="20" fill="url(#missing)"/></svg>
      <svg aria-label="Invalid reference" width="20" height="20" viewBox="0 0 20 20"><use href="${address}/reference.svg#item"/></svg>
      <svg aria-label="Invalid structure" width="20" height="20" viewBox="0 0 20 20"><foreignObject><img src="${address}/foreign"/></foreignObject></svg>
      <svg aria-label="Invalid non-scaling stroke" width="20" height="20" viewBox="0 0 20 20"><path d="M0 0 L20 20" stroke="#112233" vector-effect="non-scaling-stroke"/></svg>
      <img id="cover-vector" alt="External cover" src="/art.svg"><img id="contain-vector" alt="External contain" src="/art.svg">
      <img alt="External natural" src="/art.svg"><img alt="External blocked" src="/doctype.svg">
      </main>`};
    const optOut=await capture(vectorPage);
    assert.ok(!flatten(optOut.nodes).some(node=>node.vector));
    await assert.rejects(capture({...vectorPage,images:[{url:vectorURL,vectorSource}]}),/未启用矢量捕获/);
    const measuredVectors=await capture({...vectorPage,includeVectors:true,images:[{url:vectorURL,vectorSource},
      {url:badVectorURL,vectorSource:'<!DOCTYPE svg>'+vectorSource.replace(/^<\?xml[^?]*\?>/,'')}]});
    assert.deepEqual(measuredVectors.imageUrls,[vectorURL,badVectorURL]);
    const vectors=flatten(measuredVectors.nodes).filter(node=>node.vector);
    assert.deepEqual(vectors.map(node=>[node.name,node.type,node.width,node.height,node.vector.preserveAspectRatio]),[
      ['Inline vector','FRAME',120,80,'xMidYMid meet'],['External cover','FRAME',96,60,'xMidYMid slice'],
      ['External contain','FRAME',100,60,'xMidYMid meet'],['External natural','FRAME',36,24,'none'],
    ]);
    const inline=vectors[0];
    const [vectorGroup]=inline.vector.children;
    assert.equal(vectorGroup.tag,'g');
    assert.equal(vectorGroup.attrs.transform,'matrix(1, 0, 0, 1, 2, 3)');
    assert.equal(vectorGroup.children[0].attrs.fill,'#123456');
    assert.equal(vectorGroup.children[1].attrs.opacity,'0.6');
    assert.deepEqual(vectors[1].vector.viewBox,[0,0,36,24]);
    assert.ok(measuredVectors.warnings.some(text=>text.includes('部分 SVG 包含无法还原')));
    assert.ok(measuredVectors.warnings.includes('已忽略 SVG 中的脚本和事件'));
    const {serializeCaptureVector}=await import('../../../网页端/workbench/frontend-tools/web-capture-vector.mjs');
    for(const node of vectors){
      const safe=serializeCaptureVector(node.vector,node);
      assert.ok(safe.startsWith('<svg'));
      assert.doesNotMatch(safe,/href|url\(|onload|<script|<image/i);
      assert.doesNotMatch(safe,/#fe01ab/);
    }
    const vectorHeavy=await capture({...vectorPage,includeVectors:true,
      html:'<svg width="16" height="16" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>'.repeat(13)});
    assert.equal(flatten(vectorHeavy.nodes).filter(node=>node.vector).length,12);
    assert.ok(vectorHeavy.warnings.includes('最多捕获 12 个符合条件的可编辑 SVG'));
    await testAnimatedGif(capture,page,address);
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
  console.log('Electron layout capture, offline raster images and isolation passed');
  app.quit();
},error=>{
  console.error(error);
  app.exit(1);
});
