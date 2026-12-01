'use strict';

const MAX_BYTES=512*1024;
const MAX_EDGE=4096;
const MAX_FRAME_PIXELS=16*1024*1024;
const MAX_FRAMES=240;

function tableEntries(flags){
  return flags&0x80?2<<(flags&7):0;
}

function endSubBlocks(bytes,offset){
  while(offset<bytes.length){
    const size=bytes[offset++];
    if(!size)return offset;
    offset+=size;
  }
  return null;
}

function framePixels(bytes,offset,width,height){
  const left=bytes.readUInt16LE(offset),top=bytes.readUInt16LE(offset+2);
  const w=bytes.readUInt16LE(offset+4),h=bytes.readUInt16LE(offset+6);
  return left+w<=width&&top+h<=height?w*h:0;
}

// Validate the compressed stream using only LZW phrase lengths. No frame is
// materialized, and a stream may produce only the descriptor's pixel count.
function endImageData(bytes,offset,colors,expected,lengths){
  const minimum=bytes[offset++];
  if(minimum===undefined||minimum<2||minimum>8)return null;
  const clear=1<<minimum,stop=clear+1;
  let codeSize=minimum+1,nextCode=stop+1,previous=0,decoded=0;
  let blockEnd=offset,bits=0,available=0,started=false;
  while(offset<=bytes.length){
    while(available<codeSize){
      if(offset===blockEnd){
        const size=bytes[offset++];
        if(!size||offset+size>bytes.length)return null;
        blockEnd=offset+size;
      }
      bits|=bytes[offset++]<<available;
      available+=8;
    }
    const code=bits&((1<<codeSize)-1);
    bits>>>=codeSize;
    available-=codeSize;
    if(code===clear){
      started=true;
      codeSize=minimum+1;
      nextCode=stop+1;
      previous=0;
      continue;
    }
    if(!started)return null;
    if(code===stop){
      if(decoded!==expected)return null;
      // Some encoders flush an additional zero byte after a zero-padded stop code.
      if(bits===0){
        if(blockEnd-offset===1&&bytes[offset]===0)offset++;
        else if(offset===blockEnd&&bytes[offset]===1&&bytes[offset+1]===0)offset=blockEnd=offset+2;
      }
      return offset===blockEnd&&bytes[offset]===0?offset+1:null;
    }

    let length;
    if(code<clear){
      if(code>=colors)return null;
      length=1;
    }else if(code<nextCode){
      length=lengths[code];
    }else if(code===nextCode&&previous){
      length=previous+1;
    }else{
      return null;
    }
    decoded+=length;
    if(decoded>expected)return null;
    if(previous&&nextCode<lengths.length){
      lengths[nextCode++]=previous+1;
      if(nextCode===(1<<codeSize)&&codeSize<12)codeSize++;
    }
    previous=length;
  }
  return null;
}

function gifSize(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.length<14||bytes.length>MAX_BYTES)return null;
  const signature=bytes.toString('latin1',0,6);
  if(signature!=='GIF87a'&&signature!=='GIF89a')return null;
  const width=bytes.readUInt16LE(6),height=bytes.readUInt16LE(8);
  if(!width||width>MAX_EDGE||!height||height>MAX_EDGE)return null;
  const globalColors=tableEntries(bytes[10]);
  if(globalColors&&bytes[11]>=globalColors)return null;

  const lengths=new Uint16Array(4096);
  // Composition may cache the whole logical canvas even for a small delta frame.
  const frameBudget=Math.min(MAX_FRAMES,Math.floor(MAX_FRAME_PIXELS/(width*height)));
  let offset=13+globalColors*3,frames=0,hasImage=false,transparentIndex;
  while(offset<bytes.length){
    const block=bytes[offset++];
    if(block===0x3b)return hasImage&&offset===bytes.length&&transparentIndex===undefined?{width,height}:null;
    if(block===0x2c){
      if(offset+9>bytes.length)return null;
      const area=framePixels(bytes,offset,width,height),flags=bytes[offset+8];
      if(!area||flags&0x18||++frames>frameBudget)return null;
      const localColors=tableEntries(flags),colors=localColors||globalColors;
      if(!colors||transparentIndex>=colors)return null;
      offset=endImageData(bytes,offset+9+localColors*3,colors,area,lengths);
      if(offset===null)return null;
      transparentIndex=undefined;
      hasImage=true;
      continue;
    }
    if(block!==0x21||signature!=='GIF89a'||offset>=bytes.length)return null;
    const label=bytes[offset++];
    if(label===0xf9){
      const flags=bytes[offset+1];
      if(transparentIndex!==undefined||bytes[offset]!==4||bytes[offset+5]!==0||flags&0xe0||((flags>>2)&7)>3)return null;
      transparentIndex=flags&1?bytes[offset+4]:-1;
      offset+=6;
      continue;
    }
    if(label===0xff){
      if(bytes[offset]!==11||offset+12>bytes.length)return null;
      offset+=12;
    }else if(label===0x01){
      if(bytes[offset]!==12||offset+13>bytes.length||!globalColors)return null;
      const area=framePixels(bytes,offset+1,width,height);
      if(!area||!bytes[offset+9]||!bytes[offset+10]||bytes[offset+11]>=globalColors||
         bytes[offset+12]>=globalColors||transparentIndex>=globalColors||++frames>frameBudget)return null;
      transparentIndex=undefined;
      offset+=13;
    }else if(label!==0xfe){
      return null;
    }
    offset=endSubBlocks(bytes,offset);
    if(offset===null)return null;
  }
  return null;
}

module.exports={gifSize};
