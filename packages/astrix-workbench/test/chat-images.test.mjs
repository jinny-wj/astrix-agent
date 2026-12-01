import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {chatImageIdPattern,createChatImageStore,maxChatImageBytes} from '../../../网页端/workbench/server/chat-images.mjs';
import {staticWebpDimensions} from '../../../网页端/workbench/server/figma-webp.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSXYAAAAASUVORK5CYII=','base64');
const jpeg=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAMDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABv/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIABIIv/2Q==','base64');

const webpFixtures=[
  [7,5,'UklGRjgAAABXRUJQVlA4ICwAAABwAQCdASoHAAUAAUAmJaACdAFAAAD+72SRV6vMq//DlP/8OU//w5T/hfwAAA=='],
  [8,6,'UklGRlgAAABXRUJQVlA4WAoAAAAQAAAABwAABQAAQUxQSA8AAAABB1DAiAgABOF/20RE/0MAVlA4ICIAAABwAQCdASoIAAYAAUAmJZQCdAFAAAD+/DeG0iEGIwzrAAAA'],
  [64,36,'UklGRlQAAABXRUJQVlA4TEgAAAAvP8AIAA/wkuEvULwIbv4DDwwi2WpzdBlIBWmRhIAO6YmAiP5PAP+bWmvNQ14C1KVB2xVxTx1te+65uKeO2BPUHchLgLR4/hM='],
];

async function fixture(t){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-chat-image-test-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  return {directory,store:createChatImageStore(directory)};
}

test('PNG and JPG attachments persist exact bytes, safe names and project-scoped local references',async t=>{
  const {directory,store}=await fixture(t);
  const first={projectId:1,name:'../../封面.png',contentType:'image/png',bytes:png};
  const second={projectId:'1',name:'img\\photo.jpg',contentType:'image/jpeg',bytes:jpeg};
  const items=await Promise.all([store.storeImage(first),store.storeImage(second),store.storeImage(first)]);
  assert.equal(new Set(items.map(item=>item.id)).size,3);
  const reopened=createChatImageStore(directory);
  for(const [item,name,bytes] of [[items[0],'封面.png',png],[items[1],'photo.jpg',jpeg],[items[2],'封面.png',png]]){
    assert.match(item.id,chatImageIdPattern);
    assert.equal(item.url,`/__local/chat-images/${item.id}?projectId=1`);
    assert.equal(item.name,name);
    assert.equal(item.size,bytes.length);
    assert.deepEqual(await reopened.readImage(1,item.id),{id:item.id,name,contentType:item.contentType,size:bytes.length,bytes});
    assert.equal(await reopened.readImage(2,item.id),null);
    if(process.platform!=='win32')assert.equal((await fs.stat(path.join(directory,'chat-images','1',item.id))).mode&0o777,0o600);
  }
  assert.deepEqual((await fs.readdir(path.join(directory,'chat-images','1'))).sort(),items.map(item=>item.id).sort());
});

test('declared format, complete image containers and the upload limit are checked before writing',async t=>{
  const {directory,store}=await fixture(t);
  const upload=(bytes,contentType='image/png')=>store.storeImage({projectId:1,contentType,bytes});
  await assert.rejects(upload(png,'image/jpeg'),{status:415});
  await assert.rejects(upload(jpeg,'image/svg+xml'),{status:415});
  await assert.rejects(upload(png.subarray(0,40)),{status:415});
  await assert.rejects(upload(jpeg.subarray(0,-2),'image/jpeg'),{status:415});
  const zeroWidth=Buffer.from(png);zeroWidth.writeUInt32BE(0,16);
  await assert.rejects(upload(zeroWidth),{status:415});
  await assert.rejects(upload(Buffer.alloc(maxChatImageBytes+1)),{status:413});
  await assert.rejects(store.readImage(1,'../../other'),{status:400});
  await assert.rejects(store.storeImage({projectId:'../1',contentType:'image/png',bytes:png}),{status:400});
  await assert.rejects(fs.stat(path.join(directory,'chat-images')),{code:'ENOENT'});
});

test('SVG attachment references remain project-specific and retain native vector bytes',async t=>{
  const {directory,store}=await fixture(t);
  const contentType='image/svg+xml';
  const bytes=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5"/></svg>');
  const saved=await store.storeImage({projectId:7,contentType,bytes});
  assert.equal(saved.name,'图片.svg');
  assert.equal(saved.contentType,contentType);
  assert.deepEqual((await store.readImage(7,saved.id)).bytes,bytes);
  assert.equal(await store.readImage(8,saved.id),null);
  const unsafe=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><use href="https://example.test/icons.svg#a"/></svg>');
  await assert.rejects(store.storeImage({projectId:7,contentType,bytes:unsafe}),{status:415});
  assert.deepEqual(await fs.readdir(path.join(directory,'chat-images','7')),[saved.id]);
});

test('static WebP preserves original bytes and verifies lossy, lossless and extended dimensions',async t=>{
  const {store}=await fixture(t);
  const contentType='image/webp';
  for(const [width,height,base64] of webpFixtures){
    const bytes=Buffer.from(base64,'base64');
    assert.deepEqual(staticWebpDimensions(bytes),{width,height});
    const saved=await store.storeImage({projectId:9,contentType,bytes});
    assert.equal(saved.name,'图片.webp');
    assert.deepEqual((await store.readImage(9,saved.id)).bytes,bytes);
    await assert.rejects(store.storeImage({projectId:9,contentType,bytes:bytes.subarray(0,-1)}),{status:415});
  }
  const animation=Buffer.from(webpFixtures[1][2],'base64');
  animation[20]|=2;
  await assert.rejects(store.storeImage({projectId:9,contentType,bytes:animation}),{status:415});
});

test('Bridge raster derivatives are owned by the original WebP attachment and keep its original download',async t=>{
  const {directory,store}=await fixture(t);
  const bytes=Buffer.from(webpFixtures[1][2],'base64');
  const derivative=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC','base64');
  const original=await store.storeImage({projectId:1,name:'原图.webp',contentType:'image/webp',bytes});
  assert.deepEqual([original.width,original.height],[8,6]);
  assert.equal((await store.readImage(1,original.id,{bridgeRaster:true})).contentType,'image/webp');
  await assert.rejects(store.storeBridgePng(2,original.id,derivative),{status:404});
  await assert.rejects(store.storeBridgePng(1,original.id,jpeg),{status:415});
  await Promise.all([store.storeBridgePng(1,original.id,derivative),store.storeBridgePng(1,original.id,derivative)]);
  const reopened=createChatImageStore(directory);
  const bridge=await reopened.readImage(1,original.id,{bridgeRaster:true});
  assert.equal(bridge.id,original.id);
  assert.equal(bridge.name,'原图.webp');
  assert.equal(bridge.contentType,'image/png');
  assert.deepEqual(bridge.bytes,derivative);
  assert.deepEqual((await reopened.readImage(1,original.id)).bytes,bytes);
  assert.equal(await reopened.readImage(2,original.id,{bridgeRaster:true}),null);
  const pngAttachment=await store.storeImage({projectId:1,contentType:'image/png',bytes:derivative});
  await assert.rejects(store.storeBridgePng(1,pngAttachment.id,derivative),{status:415});
});

test('image reads refuse symbolic links to another project', {skip:process.platform==='win32'},async t=>{
  const {directory,store}=await fixture(t);
  const image=await store.storeImage({projectId:1,contentType:'image/png',bytes:png});
  const root=path.join(directory,'chat-images');
  await fs.symlink(path.join(root,'1'),path.join(root,'2'));
  await assert.rejects(store.readImage(2,image.id),{status:403});
  await fs.mkdir(path.join(root,'3'));
  await fs.symlink(path.join(root,'1',image.id),path.join(root,'3',image.id));
  await assert.rejects(store.readImage(3,image.id),{status:403});
});
