function bitstreamDimensions(bytes,start,length,type){
  if(type==='VP8L'){
    if(length<6||bytes[start]!==0x2f)return null;
    const bits=bytes.readUInt32LE(start+1);
    if(bits>>>29)return null;
    return {width:(bits&0x3fff)+1,height:((bits>>>14)&0x3fff)+1};
  }
  if(length<11||(bytes[start]&1)||bytes[start+3]!==0x9d||bytes[start+4]!==1||bytes[start+5]!==0x2a)return null;
  const width=bytes.readUInt16LE(start+6)&0x3fff;
  const height=bytes.readUInt16LE(start+8)&0x3fff;
  return width&&height?{width,height}:null;
}

// A static WebP contains exactly one VP8 or VP8L image. Its dimensions must
// agree with the optional extended canvas. Do not accept animated sequences.
export function staticWebpDimensions(input){
  if(!(input instanceof Uint8Array)||input.length<26)return null;
  const bytes=Buffer.from(input.buffer,input.byteOffset,input.byteLength);
  if(bytes.toString('latin1',0,4)!=='RIFF'||bytes.toString('latin1',8,12)!=='WEBP'||
    bytes.readUInt32LE(4)!==bytes.length-8)return null;
  let canvas=null,dimensions=null;
  for(let offset=12;offset<bytes.length;){
    if(offset+8>bytes.length)return null;
    const type=bytes.toString('latin1',offset,offset+4);
    const length=bytes.readUInt32LE(offset+4);
    const start=offset+8,end=start+length,next=end+(length&1);
    if(next>bytes.length||(next!==end&&bytes[end]!==0))return null;
    if(type==='VP8X'){
      if(offset!==12||length!==10||(bytes[start]&0xc3)||bytes.readUIntLE(start+1,3)!==0)return null;
      canvas={width:bytes.readUIntLE(start+4,3)+1,height:bytes.readUIntLE(start+7,3)+1};
    }else if(type==='ANIM'||type==='ANMF'){
      return null;
    }else if(type==='VP8 '||type==='VP8L'){
      if(dimensions||!(dimensions=bitstreamDimensions(bytes,start,length,type)))return null;
    }
    offset=next;
  }
  if(!dimensions||(canvas&&(canvas.width!==dimensions.width||canvas.height!==dimensions.height)))return null;
  return dimensions;
}
