'use strict';

const MAX_DIMENSION=4096;

function codedSize(bytes,start,length,type){
  if(type==='VP8L'){
    if(length<6||bytes[start]!==0x2f)return null;
    const header=bytes.readUInt32LE(start+1);
    if(header>>>29)return null;
    return {width:(header&0x3fff)+1,height:((header>>>14)&0x3fff)+1};
  }
  if(length<11||bytes.readUIntBE(start+3,3)!==0x9d012a)return null;
  const tag=bytes.readUIntLE(start,3),partitionLength=tag>>>5;
  if((tag&0x19)!==0x10||partitionLength===0||partitionLength>length-10)return null;
  // Static previews use the coded geometry. VP8 video scaling is excluded.
  return {width:bytes.readUInt16LE(start+6),height:bytes.readUInt16LE(start+8)};
}

function allowedSize({width,height}){
  return width>0&&width<=MAX_DIMENSION&&height>0&&height<=MAX_DIMENSION;
}

// Check the static subset of WebP before handing a bounded asset to a decoder.
// Optional profile/metadata chunks are opaque. Animation and custom chunks are excluded.
function staticWebpSize(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.length<26||
    bytes.toString('latin1',0,4)!=='RIFF'||bytes.toString('latin1',8,12)!=='WEBP'||
    bytes.readUInt32LE(4)!==bytes.length-8)return null;
  let canvas,flags=0,image,alpha;
  const included=new Set();
  for(let offset=12;offset<bytes.length;){
    if(bytes.length-offset<8)return null;
    const type=bytes.toString('latin1',offset,offset+4),length=bytes.readUInt32LE(offset+4);
    const start=offset+8,end=start+length,next=end+(length&1);
    if(next>bytes.length||(next!==end&&bytes[end]!==0)||included.has(type))return null;
    included.add(type);
    switch(type){
      case 'VP8X':
        if(offset!==12||length!==10||bytes.readUIntLE(start+1,3)!==0)return null;
        flags=bytes[start];
        if(flags&0xc3)return null; // Reserved fields and animation flag.
        canvas={width:bytes.readUIntLE(start+4,3)+1,height:bytes.readUIntLE(start+7,3)+1};
        if(!allowedSize(canvas))return null;
        break;
      case 'ICCP':
        if(!(flags&0x20)||length===0||alpha||image)return null;
        break;
      case 'EXIF':
        if(!(flags&0x08)||length===0)return null;
        break;
      case 'XMP ':
        if(!(flags&0x04)||length===0)return null;
        break;
      case 'ALPH': {
        if(!(flags&0x10)||image||length<2)return null;
        const header=bytes[start];
        if(header&0xe2)return null;
        alpha={compressed:Boolean(header&1),length:length-1};
        break;
      }
      case 'VP8 ':
      case 'VP8L':
        if(image||!canvas&&(offset!==12||next!==bytes.length)||(type==='VP8L'&&alpha))return null;
        image=codedSize(bytes,start,length,type);
        if(!image||!allowedSize(image))return null;
        break;
      default:
        return null;
    }
    offset=next;
  }
  if(!image||canvas&&(canvas.width!==image.width||canvas.height!==image.height))return null;
  // VP8L carries transparency intrinsically; its alpha bit is only a decode hint.
  if(Boolean(flags&0x20)!==included.has('ICCP')||Boolean(flags&0x08)!==included.has('EXIF')||
    Boolean(flags&0x04)!==included.has('XMP ')||included.has('VP8 ')&&Boolean(flags&0x10)!==Boolean(alpha))return null;
  if(alpha&&!alpha.compressed&&alpha.length!==image.width*image.height)return null;
  return image;
}

module.exports={staticWebpSize};
