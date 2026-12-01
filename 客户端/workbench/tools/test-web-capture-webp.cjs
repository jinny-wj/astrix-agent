'use strict';

const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {app,BrowserWindow,nativeImage,session}=require('electron');
const {createWebCaptureRenderer}=require('../desktop/web-capture-renderer.cjs');

const profile=fs.mkdtempSync(path.join(os.tmpdir(),'astrix-capture-webp-test-'));
app.setPath('userData',profile);
app.setPath('sessionData',profile);
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed',()=>{});
process.on('exit',()=>fs.rmSync(profile,{recursive:true,force:true}));

function makeImages(){
  const canvas=document.createElement('canvas');
  canvas.width=4;
  canvas.height=3;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#0044cc';
  ctx.fillRect(0,0,4,3);
  ctx.clearRect(0,0,2,1);
  ctx.fillStyle='rgba(20,70,90,0.5)';
  ctx.fillRect(1,0,1,1);
  const small=canvas.toDataURL('image/webp',0.8);

  canvas.width=1024;
  canvas.height=768;
  const pixels=ctx.createImageData(canvas.width,canvas.height);
  let entropy=1;
  for(let y=0;y<canvas.height;y++){
    for(let x=0;x<canvas.width;x++){
      const index=(y*canvas.width+x)*4;
      for(let channel=0;channel<3;channel++){
        entropy=(Math.imul(entropy,1664525)+1013904223)>>>0;
        pixels.data[index+channel]=entropy>>>24;
      }
      pixels.data[index+3]=x<24?0:255;
    }
  }
  ctx.putImageData(pixels,0,0);
  return {small,large:canvas.toDataURL('image/webp',0.35),fullPng:canvas.toDataURL('image/png').length};
}

const flatten=nodes=>nodes.flatMap(node=>[node,...flatten(node.children||[])]);
function asset(dataURL,url,width,height){
  assert.match(dataURL,/^data:image\/webp;base64,/);
  const base64=dataURL.split(',')[1];
  const bytes=Buffer.from(base64,'base64');
  assert.ok(bytes.length<=512*1024);
  return {url,id:createHash('sha256').update(bytes).digest('hex'),contentType:'image/webp',width,height,base64};
}
function decodedPNG(record,source,validate){
  assert.equal(record?.sourceId,source.id);
  assert.equal(record.contentType,'image/png');
  assert.deepEqual(Object.keys(record).sort(),['base64','contentType','height','sourceId','width']);
  const bytes=Buffer.from(record.base64,'base64');
  assert.ok(bytes.length<=512*1024);
  const {width,height}=validate(bytes,record.contentType);
  assert.deepEqual({width,height},{width:record.width,height:record.height});
  const image=nativeImage.createFromBuffer(bytes);
  assert.deepEqual(image.getSize(),{width:record.width,height:record.height});
  return image.toBitmap();
}
async function run(){
  const {captureImageAssetFromBytes:validate}=await import('../../../网页端/workbench/server/web-capture-images.mjs');
  const generator=new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true}});
  let inputs;
  try{
    await generator.loadURL('data:text/html,<!doctype html>');
    inputs=await generator.webContents.executeJavaScript('('+makeImages.toString()+')()');
  }finally{generator.destroy();}
  const origin='https://offline.example',small=asset(inputs.small,origin+'/photo.webp',4,3);
  const large=asset(inputs.large,origin+'/large.webp',1024,768);
  assert.ok(inputs.fullPng>Math.ceil(512*1024/3)*4);
  const capture=createWebCaptureRenderer({BrowserWindow,session});
  const page={url:origin+'/page.html',width:512};
  const tiny=await capture({...page,images:[small,large],html:`<style>
    #background { width:80px;height:60px;background:url(/photo.webp) center/contain no-repeat }
  </style><img width="40" height="30" alt="Foreground" src="/photo.webp"><div id="background"></div>`});
  assert.equal(tiny.convertedImages.length,1);
  const converted=tiny.convertedImages[0];
  assert.equal(converted.width,small.width);
  assert.equal(converted.height,small.height);
  const pixels=decodedPNG(converted,small,validate);
  assert.equal(pixels[3],0);
  assert.ok(pixels[7]>=125&&pixels[7]<=130);
  assert.equal(pixels[11],255);
  assert.deepEqual(flatten(tiny.nodes).filter(node=>node.imageId).map(node=>[node.name,node.imageId,node.width,node.height]),[
    ['Foreground',small.id,40,30],['background 背景图片',small.id,80,60],
  ]);

  const larger=await capture({...page,images:[large],html:'<img width="320" height="240" alt="Large" src="/large.webp">'});
  const reduced=larger.convertedImages?.[0];
  const reducedPixels=decodedPNG(reduced,large,validate);
  assert.ok(reduced.width<large.width&&reduced.height<large.height);
  assert.equal(reducedPixels[3],0);
  assert.ok(larger.warnings.some(warning=>warning.includes('已降低分辨率')));
  const imageLayer=flatten(larger.nodes).find(node=>node.imageId===large.id);
  assert.deepEqual([imageLayer.width,imageLayer.height],[320,240]);

  await assert.rejects(capture({...page,images:[{...small,width:5}],html:'<p>invalid metadata</p>'}),/校验失败/);
}

app.whenReady().then(run).then(()=>{console.log('Static WebP capture passed');app.exit(0);},error=>{console.error(error);app.exit(1);});
