const decimal='[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
const numberPattern=new RegExp('^'+decimal+'$');
const geometryLimit=100_000;
const maxVectorElements=64;
const maxPathLength=8_192;
export const maxCaptureVectors=12;
export const maxCaptureVectorBytes=64*1024;
export const maxCaptureVectorTotalBytes=384*1024;

const alignment=new Set(['none','xMidYMid meet','xMidYMid slice']);
const shapes={
  g:[],path:['d'],rect:['x','y','width','height','rx','ry'],
  circle:['cx','cy','r'],ellipse:['cx','cy','rx','ry'],
  line:['x1','y1','x2','y2'],polyline:['points'],polygon:['points'],
};
const styles=new Set(['transform','fill','stroke','opacity','fill-opacity','stroke-opacity',
  'stroke-width','stroke-linecap','stroke-linejoin','fill-rule','stroke-miterlimit','stroke-dasharray','stroke-dashoffset']);
const choices={
  'stroke-linecap':['butt','round','square'],'stroke-linejoin':['miter','round','bevel'],
  'fill-rule':['nonzero','evenodd'],
};
const arity={A:7,C:6,H:1,L:2,M:2,Q:4,S:4,T:2,V:1,Z:0};
const transformArity={matrix:[6],translate:[1,2],scale:[1,2],rotate:[1,3],skewX:[1],skewY:[1]};
const extent=new Set(['width','height','r','rx','ry','stroke-width']);
const opacity=new Set(['opacity','fill-opacity','stroke-opacity']);
const bad=()=>new TypeError('网页矢量包含不支持的 SVG 元素、属性或几何');
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

function numeric(value,min=-geometryLimit,max=geometryLimit){
  if(typeof value!=='number'&&(typeof value!=='string'||!numberPattern.test(value.trim())))throw bad();
  const number=Number(value);
  if(!Number.isFinite(number)||number<min||number>max)throw bad();
  return number===0?0:number;
}

function tokens(value,pattern){
  if(typeof value!=='string'||value.length>maxPathLength)throw bad();
  const result=[];
  let offset=0;
  for(const match of value.matchAll(pattern)){
    if(!/^[\s,]*$/.test(value.slice(offset,match.index)))throw bad();
    result.push(match[0]);
    offset=match.index+match[0].length;
  }
  if(!result.length||!/^[\s,]*$/.test(value.slice(offset)))throw bad();
  return result;
}

function numberList(value,min,max){
  return tokens(value,new RegExp(decimal,'g')).map(token=>numeric(token,min,max));
}

function pathData(value){
  const parts=tokens(value,new RegExp(decimal+'|[A-Za-z]','g'));
  if(!/^[Mm]$/.test(parts[0]))throw bad();
  const result=[];
  for(let index=0;index<parts.length;){
    const command=parts[index++];
    if(!/^[AaCcHhLlMmQqSsTtVvZz]$/.test(command))throw bad();
    const type=command.toUpperCase(),size=arity[type];
    result.push(command);
    const start=index;
    while(index<parts.length&&numberPattern.test(parts[index])){
      if(!size)throw bad();
      const coordinate=(index-start)%size,number=numeric(parts[index++]);
      if(type==='A'&&((coordinate<2&&number<0)||([3,4].includes(coordinate)&&number!==0&&number!==1)))throw bad();
      result.push(number);
    }
    if(size&&(index===start||(index-start)%size))throw bad();
  }
  const normalized=result.join(' ');
  if(normalized.length>maxPathLength)throw bad();
  return normalized;
}

function transformList(value){
  if(typeof value!=='string'||value.length>2048)throw bad();
  let offset=0;
  const result=[];
  for(const match of value.matchAll(/(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^()]*)\)/g)){
    if(!/^[\s,]*$/.test(value.slice(offset,match.index))||result.length>=20)throw bad();
    const args=numberList(match[2]);
    if(!transformArity[match[1]].includes(args.length))throw bad();
    result.push(match[1]+'('+args.join(' ')+')');
    offset=match.index+match[0].length;
  }
  if(!result.length||!/^[\s,]*$/.test(value.slice(offset)))throw bad();
  return result.join(' ');
}

function safePaint(value){
  if(typeof value!=='string')throw bad();
  value=value.trim().toLowerCase();
  if(value==='none'||/^#(?:[a-f0-9]{3}|[a-f0-9]{4}|[a-f0-9]{6}|[a-f0-9]{8})$/.test(value))return value;
  const rgb=/^rgba?\(\s*(\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})(?:,\s*([\d.]+))?\s*\)$/.exec(value);
  if(!rgb)throw bad();
  const hex=rgb.slice(1,4).map(channel=>numeric(channel,0,255).toString(16).padStart(2,'0')).join('');
  const alpha=rgb[4]===undefined?1:numeric(rgb[4],0,1);
  return '#'+hex+(alpha===1?'':Math.round(alpha*255).toString(16).padStart(2,'0'));
}

function attribute(tag,key,value){
  if(!shapes[tag].includes(key)&&!styles.has(key))throw bad();
  if(key==='d')return pathData(value);
  if(key==='transform')return transformList(value);
  if(key==='fill'||key==='stroke')return safePaint(value);
  if(Object.hasOwn(choices,key)){
    if(!choices[key].includes(value))throw bad();
    return value;
  }
  if(key==='points'){
    const coordinates=numberList(value);
    if(coordinates.length%2||coordinates.length<(tag==='polygon'?6:4))throw bad();
    const normalized=coordinates.join(' ');
    if(normalized.length>maxPathLength)throw bad();
    return normalized;
  }
  if(key==='stroke-dasharray')return value==='none'?'none':numberList(value,0,geometryLimit).join(' ');
  if(opacity.has(key))return String(numeric(value,0,1));
  return String(numeric(value,key==='stroke-miterlimit'?1:extent.has(key)?0:-geometryLimit));
}

export function normalizeCaptureVector(value){
  if(!object(value)||!Array.isArray(value.viewBox)||value.viewBox.length!==4||
    Object.keys(value).some(key=>!['viewBox','preserveAspectRatio','children'].includes(key)))throw bad();
  const viewBox=value.viewBox.map((entry,index)=>numeric(entry,index<2?-geometryLimit:0.000001));
  const preserveAspectRatio=value.preserveAspectRatio??'xMidYMid meet';
  if(!alignment.has(preserveAspectRatio))throw bad();
  let count=0,characters=0;
  function read(children,depth){
    if(!Array.isArray(children)||!children.length||children.length>maxVectorElements||depth>8)throw bad();
    return children.map(shape=>{
      if(++count>maxVectorElements||!object(shape)||!Object.hasOwn(shapes,shape.tag)||!object(shape.attrs)||
        Object.keys(shape).some(key=>!['tag','attrs','children'].includes(key)))throw bad();
      const {tag}=shape,attrs={};
      for(const key of Object.keys(shape.attrs).sort()){
        attrs[key]=attribute(tag,key,shape.attrs[key]);
        characters+=key.length+attrs[key].length+4;
        if(characters>maxCaptureVectorBytes-2048)throw bad();
      }
      if(tag==='path'&&!attrs.d||['polygon','polyline'].includes(tag)&&!attrs.points||
        tag!=='g'&&shape.children!==undefined)throw bad();
      return {tag,attrs,...(tag==='g'&&{children:read(shape.children,depth+1)})};
    });
  }
  return {viewBox,preserveAspectRatio,children:read(value.children,1)};
}

const xml=value=>String(value).replace(/[&<>"]/g,character=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[character]);
export function serializeCaptureVector(value,{width,height}){
  const vector=normalizeCaptureVector(value);
  const draw=({tag,attrs,children})=>{
    const properties=Object.entries(attrs).map(([key,value])=>' '+key+'="'+xml(value)+'"').join('');
    return children?'<'+tag+properties+'>'+children.map(draw).join('')+'</'+tag+'>':'<'+tag+properties+'/>';
  };
  return '<svg xmlns="http://www.w3.org/2000/svg" width="'+numeric(width,0.01)+'" height="'+numeric(height,0.01)+
    '" viewBox="'+vector.viewBox.join(' ')+'" preserveAspectRatio="'+vector.preserveAspectRatio+'">'+
    vector.children.map(draw).join('')+'</svg>';
}
