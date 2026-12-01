import {pngDimensions} from './figma-png.mjs';

const svgNamespace='http://www.w3.org/2000/svg';
const xlinkNamespace='http://www.w3.org/1999/xlink';
const maxSvgBytes=3*1024*1024;
const maxElements=12000;
const maxDepth=80;
const svgElements=new Set(('svg g defs title desc symbol use path rect circle ellipse line polyline polygon text '+
  'tspan textPath linearGradient radialGradient stop clipPath mask pattern marker filter feBlend feColorMatrix '+
  'feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight '+
  'feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feMerge feMergeNode feMorphology '+
  'feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence').split(' '));
const presentationAttrs=new Set(('fill fill-rule fill-opacity opacity stroke stroke-width stroke-opacity '+
  'stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset clip-rule clip-path '+
  'mask mask-type filter color stop-color stop-opacity flood-color flood-opacity lighting-color mix-blend-mode isolation '+
  'display visibility overflow font-family font-size font-weight font-style font-variant letter-spacing '+
  'word-spacing text-anchor dominant-baseline alignment-baseline baseline-shift text-decoration '+
  'vector-effect paint-order shape-rendering image-rendering text-rendering color-interpolation '+
  'color-interpolation-filters marker-start marker-mid marker-end').split(' '));
const geometryAttrs=new Set(('id class role aria-label aria-hidden xml:space version viewBox preserveAspectRatio '+
  'width height x y x1 x2 y1 y2 cx cy fx fy fr r rx ry d points refX refY markerUnits markerWidth markerHeight '+
  'orient rotate dx dy textLength lengthAdjust startOffset method spacing transform gradientTransform '+
  'gradientUnits spreadMethod offset clipPathUnits maskUnits maskContentUnits patternUnits patternContentUnits '+
  'patternTransform filterUnits primitiveUnits in in2 result mode type values operator k1 k2 k3 k4 order '+
  'kernelMatrix divisor bias targetX targetY edgeMode kernelUnitLength preserveAlpha surfaceScale '+
  'diffuseConstant specularConstant specularExponent scale xChannelSelector yChannelSelector azimuth elevation '+
  'tableValues slope intercept amplitude exponent stdDeviation radius baseFrequency numOctaves seed '+
  'stitchTiles z limitingConeAngle pointsAtX pointsAtY pointsAtZ').split(' '));
const localReference=/^#[A-Za-z0-9_.:-]+$/;
const namespaceAttrs=new Map([['xmlns',svgNamespace],['xmlns:xlink',xlinkNamespace]]);
const characterReferences={amp:'&',lt:'<',gt:'>',apos:"'",quot:'"'};

function invalidSvg(message='SVG 文件无效，请上传静态矢量 SVG。'){
  return Object.assign(new Error(message),{status:415,code:'FIGMA_SVG_INVALID_ASSET'});
}

function xmlText(value){
  return value.replace(/&(?:#x[\da-fA-F]{1,6}|#\d{1,7}|[a-z]{2,5});|&/g,reference=>{
    if(reference.startsWith('&#')){
      const character=reference[2]==='x'?Number.parseInt(reference.slice(3,-1),16):Number(reference.slice(2,-1));
      if(character!==9&&character!==10&&character!==13&&
        (character<32||character>0x10ffff||character>=0xd800&&character<=0xdfff||character===0xfffe||character===0xffff))throw invalidSvg();
      return String.fromCodePoint(character);
    }
    const text=characterReferences[reference.slice(1,-1)];
    if(text===undefined)throw invalidSvg();
    return text;
  });
}

function cssValue(value){
  // Only local paint-server references may contain a URL. Reject CSS escapes
  // and unvalidated functions before the asset can reach either parser.
  const paintServer=/^url\(\s*(#[A-Za-z0-9_.:-]+)\s*\)(?:\s+(?:none|currentColor|#[\da-fA-F]{3,8}|[A-Za-z]+))?$/;
  if(paintServer.test(value))return true;
  if(!/^[\w\s#,.%+()'"/-]*$/u.test(value))return false;
  return !value.includes('(')||/^(?:rgb|rgba|hsl|hsla)\([\d\s.,%+/-]+\)$/.test(value);
}

function embeddedRaster(value){
  const match=/^data:image\/(png|jpeg|gif|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
  if(!match)return false;
  const [,type,base64]=match,bytes=Buffer.from(base64,'base64');
  if(bytes.toString('base64')!==base64)return false;
  if(type==='png')return !!pngDimensions(bytes,{verifyContents:true});
  if(type==='jpeg')return bytes.subarray(0,3).toString('hex')==='ffd8ff';
  if(type==='gif')return /^GIF8[79]a$/.test(bytes.subarray(0,6).toString('ascii'));
  return bytes.subarray(0,4).toString('ascii')==='RIFF'&&bytes.subarray(8,12).toString('ascii')==='WEBP';
}

function checkAttributes(raw,tag){
  const attributes=new Map();
  const attribute=/\s+([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/gy;
  let offset=0;
  while(offset<raw.length){
    if(!raw.slice(offset).trim())break;
    const match=attribute.exec(raw);
    if(!match||attributes.has(match[1]))throw invalidSvg();
    offset=attribute.lastIndex;
    const [,name,quoted,single]=match;
    const decoded=xmlText(quoted??single);
    const value=decoded.trim();
    if(namespaceAttrs.has(name)){
      if(decoded!==namespaceAttrs.get(name))throw invalidSvg();
    }else if(name==='href'||name==='xlink:href'){
      if(tag==='image'){
        if(!embeddedRaster(value))throw invalidSvg('SVG 图像必须是内嵌的位图。');
      }else if(!['use','textPath','linearGradient','radialGradient','pattern'].includes(tag)||!localReference.test(value))throw invalidSvg('SVG 只能引用文件内的元素。');
    }else if(name==='style'){
      for(const declaration of value.split(';').filter(row=>row.trim())){
        const separator=declaration.indexOf(':');
        if(separator<0||!presentationAttrs.has(declaration.slice(0,separator).trim())||!cssValue(declaration.slice(separator+1).trim()))throw invalidSvg('SVG 包含不支持的样式。');
      }
    }else if(presentationAttrs.has(name)){
      if(!cssValue(value))throw invalidSvg('SVG 包含不支持的样式或外链。');
    }else if(!geometryAttrs.has(name)){
      throw invalidSvg('SVG 包含不支持的属性。');
    }
    if(name==='id'&&!localReference.test('#'+value))throw invalidSvg();
    attributes.set(name,value);
  }
  return attributes;
}

export function validateFigmaSvg(bytes,{allowEmbeddedRaster=false}={}){
  if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>maxSvgBytes)throw invalidSvg('请使用不超过 3 MB 的 SVG。');
  let source;
  try{source=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw invalidSvg('SVG 必须使用 UTF-8 编码。');}
  if(/[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFE\uFFFF]/u.test(source))throw invalidSvg();
  const declaration=/^<\?xml\s+version\s*=\s*(?:"1\.0"|'1\.0')(?:\s+encoding\s*=\s*(?:"[Uu][Tt][Ff]-8"|'[Uu][Tt][Ff]-8'))?(?:\s+standalone\s*=\s*(?:"(?:yes|no)"|'(?:yes|no)'))?\s*\?>/;
  const stack=[];
  const tokens=/<!--(?:[^-]|-(?!-))*-->|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)(?=[\s/>])((?:"[^"<]*"|'[^'<]*'|[^"'<>])*)>|[^<]+/gy;
  const markup=source.replace(declaration,'');
  let elementCount=0,offset=0;
  while(offset<markup.length){
    const token=tokens.exec(markup);
    if(!token)throw invalidSvg('SVG 必须是无脚本、无外链的静态矢量文件。');
    offset=tokens.lastIndex;
    const [raw,closing,tag,attr]=token;
    if(raw.startsWith('<!--'))continue;
    if(closing){
      if(stack.pop()?.tag!==closing)throw invalidSvg();
    }else if(tag){
      if(!svgElements.has(tag)&&!(allowEmbeddedRaster&&tag==='image'))throw invalidSvg('SVG 包含不支持的元素，请先转为静态矢量。');
      if(!stack.length&&(elementCount||tag!=='svg'))throw invalidSvg();
      const selfClosing=attr.endsWith('/');
      const attributes=checkAttributes(selfClosing?attr.slice(0,-1):attr,tag);
      if(!elementCount&&attributes.get('xmlns')!==svgNamespace)throw invalidSvg('SVG 根元素缺少正确的命名空间。');
      if(++elementCount>maxElements||stack.length>=maxDepth)throw invalidSvg('SVG 结构过于复杂。');
      const hasXlink=attributes.has('xmlns:xlink')||stack.at(-1)?.hasXlink===true;
      if(attributes.has('xlink:href')&&!hasXlink)throw invalidSvg();
      if(!selfClosing)stack.push({tag,hasXlink});
    }else if(raw.trim()){
      if(!['title','desc','text','tspan','textPath'].includes(stack.at(-1)?.tag))throw invalidSvg();
      xmlText(raw);
    }
  }
  if(stack.length||elementCount<2)throw invalidSvg();
  return source;
}
