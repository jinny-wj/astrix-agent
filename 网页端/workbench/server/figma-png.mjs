import * as zlib from 'node:zlib';

const signature=Buffer.from([137,80,78,71,13,10,26,10]);
const bitDepths=new Map([[0,[1,2,4,8,16]],[2,[8,16]],[3,[1,2,4,8]],[4,[8,16]],[6,[8,16]]]);

export function pngDimensions(bytes,{verifyContents=false}={}){
  if(!Buffer.isBuffer(bytes)||bytes.length<45||!bytes.subarray(0,8).equals(signature)||bytes.readUInt32BE(8)!==13||
    bytes.toString('ascii',12,16)!=='IHDR')return null;
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
  if(!width||!height||width>0x7fffffff||height>0x7fffffff)return null;
  if(verifyContents&&(!bitDepths.get(bytes[25])?.includes(bytes[24])||bytes[26]||bytes[27]||bytes[28]>1))return null;
  // crc32 is available from Node 22.2. Older supported Node 22 runtimes
  // still enforce complete chunk framing and terminal IEND.
  const crc=verifyContents?zlib.crc32:null;
  let data=false;
  for(let offset=8;offset+12<=bytes.length;){
    const length=bytes.readUInt32BE(offset),end=offset+12+length;
    if(end>bytes.length)return null;
    const type=bytes.toString('ascii',offset+4,offset+8);
    if(crc&&crc(bytes.subarray(offset+4,end-4))!==bytes.readUInt32BE(end-4))return null;
    if(verifyContents&&offset>8&&type==='IHDR')return null;
    if(type==='IDAT'&&length)data=true;
    if(type==='IEND')return length===0&&end===bytes.length&&data?{width,height}:null;
    offset=end;
  }
  return null;
}
