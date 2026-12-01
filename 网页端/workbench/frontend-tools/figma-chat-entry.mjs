// The recovered composer expects the old embedded canvas. Keep its other
// flows intact and use the project-bound Figma target for local Design chat.
const patches = [
  [
    'const Pc=()=>{',
    'const astrixFigmaChatFileKey=()=>window.__M0_LOCAL_RUNTIME__?window.__astrixFigmaChatFileKey?.():void 0,astrixFigmaChatMatches=(fileKey,target)=>!!fileKey&&(!target||fileKey===target);const Pc=()=>{',
  ],
  [
    'ee=E(()=>X.value&&!!ze.value&&(ct.value!=="ready"||!He.value)),Me=E(()=>ee.value?',
    'astrixBridgeFileKey=j(astrixFigmaChatFileKey()),astrixBridgeReady=E(()=>astrixFigmaChatMatches(astrixBridgeFileKey.value,ze.value)),ee=E(()=>X.value&&(astrixBridgeFileKey.value!==void 0?!astrixBridgeReady.value:!!ze.value&&(ct.value!=="ready"||!He.value))),Me=E(()=>ee.value?astrixBridgeFileKey.value!==void 0?"请在当前设计稿中连接 Astrix Figma Bridge 并选中图层":',
  ],
  [
    'const Un=E(()=>!(e.isLoading',
    'if(window.__M0_LOCAL_RUNTIME__){const readAstrixBridge=()=>{astrixBridgeFileKey.value=astrixFigmaChatFileKey()};dn(window,"m0-local-figma-context",readAstrixBridge);Te([X,ze],readAstrixBridge,{flush:"post"})}const Un=E(()=>!(e.isLoading',
  ],
  [
    'function Bb({isStitchMode:e,projectManager:t})',
    'function Bb({isStitchMode:e,projectManager:t,astrixBridgeTarget})',
  ],
  [
    '=Bb({isStitchMode:X,projectManager:U})',
    '=Bb({isStitchMode:X,projectManager:U,astrixBridgeTarget:()=>ze.value})',
  ],
  [
    'ensureEditableCanvasBeforeSend:async(S=[])=>e.value?(u=S,await a({force:!0}),n.value&&s.value==="edit"?(u=[],!0):await v()):!0,',
    'ensureEditableCanvasBeforeSend:async(S=[])=>{const fileKey=astrixFigmaChatFileKey();if(e.value&&fileKey!==void 0)return astrixFigmaChatMatches(fileKey,astrixBridgeTarget?.());return e.value?(u=S,await a({force:!0}),n.value&&s.value==="edit"?(u=[],!0):await v()):!0},',
  ],
  [
    'if(!await ot(ne.design_figma))return ne.design_figma?.length&&(r.value="",A()),!1;',
    'if(!await ot(ne.design_figma))return astrixFigmaChatFileKey()===void 0&&ne.design_figma?.length&&(r.value="",A()),!1;',
  ],
  [
    'if($.value&&!window.m0Canvas){je.emit("SwitchToFigmaTab",{pendingMessage:Y,pendingContext:ye,pendingCommandInfo:Ee});return}if($.value&&window.m0Canvas){',
    'const astrixFileKey=$.value?astrixFigmaChatFileKey():void 0;if(astrixFileKey!==void 0){if(!astrixFigmaChatMatches(astrixFileKey,He))return;ct.figmaFileKey=astrixFileKey}else if($.value&&!window.m0Canvas){je.emit("SwitchToFigmaTab",{pendingMessage:Y,pendingContext:ye,pendingCommandInfo:Ee});return}else if($.value&&window.m0Canvas){',
  ],
  [
    'cd=E(()=>Gs.value&&X.value&&ct.value==="ready"&&He.value&&Un.value),ud=(L=6e4)=>new Promise(N=>{const ne=()=>Un.value&&ct.value==="ready"&&He.value;if(ne()){N(!0);return}if(ct.value==="error"){N(!1);return}const ge=Le=>{window.clearTimeout(Ae),Ie(),N(Le)},Ie=Te([Un,ct,He],()=>{if(ne()){ge(!0);return}ct.value==="error"&&ge(!1)})',
    'astrixOrLegacyReady=E(()=>astrixBridgeFileKey.value!==void 0?astrixBridgeReady.value:ct.value==="ready"&&He.value),cd=E(()=>Gs.value&&X.value&&astrixOrLegacyReady.value&&Un.value),ud=(L=6e4)=>new Promise(N=>{const ne=()=>Un.value&&astrixOrLegacyReady.value,failed=()=>astrixBridgeFileKey.value===void 0&&ct.value==="error";if(ne()){N(!0);return}if(failed()){N(!1);return}const ge=Le=>{window.clearTimeout(Ae),Ie(),N(Le)},Ie=Te([Un,astrixOrLegacyReady,astrixBridgeFileKey,ct],()=>{if(ne()){ge(!0);return}failed()&&ge(!1)})',
  ],
  [
    'function ld(L){An.value=L.isMultimodal,l("model-change",L)}',
    'const astrixCanvasStatus=E(()=>astrixBridgeFileKey.value===void 0?Pt.value:astrixBridgeReady.value?{tone:"is-edit",detail:"Bridge 已连接",tip:"当前 Figma 选区已同步。图层修改以插件执行回执为准。"}:{tone:"is-pending",detail:"等待 Bridge 选区",tip:"请在当前设计稿中连接 Astrix Figma Bridge 并选中图层。"});function ld(L){An.value=L.isMultimodal,l("model-change",L)}',
  ],
  [
    'content:P(Pt).tip,position:"top",mini:""',
    'content:P(astrixCanvasStatus).tip,position:"top",mini:""',
  ],
  [
    'class:he(["canvas-status",P(Pt).tone]),onClick:oe',
    'class:he(["canvas-status",P(astrixCanvasStatus).tone]),onClick:P(astrixBridgeFileKey)===void 0?oe:void 0',
  ],
  [
    'W(P(Pt).detail)',
    'W(P(astrixCanvasStatus).detail)',
  ],
  [
    'const readAstrixBridge=()=>{astrixBridgeFileKey.value=astrixFigmaChatFileKey()};',
    'const readAstrixBridge=()=>{astrixBridgeFileKey.value=astrixFigmaChatFileKey();astrixSelectionView.value=window.__astrixFigmaChatView?.()};',
  ],
  [
    'astrixBridgeFileKey=j(astrixFigmaChatFileKey()),astrixBridgeReady=',
    'astrixBridgeFileKey=j(astrixFigmaChatFileKey()),astrixSelectionView=j(window.__astrixFigmaChatView?.()),astrixBridgeReady=',
  ],
  [
    'if(!Un.value)return!1;Gs.value=!1;const L=r.value,N=sd(L),ne=s(c.value);a(L,ne)',
    'if(!Un.value)return!1;const astrixTarget=window.__astrixFigmaChatContext?.();if(astrixTarget===null)return!1;Gs.value=!1;const L=r.value,N=sd(L),ne=s(c.value);a(L,ne)',
  ],
  [
    'const Ae={...ne,figmaAssets:cw(ge)};return l("send"',
    'const Ae={...ne,figmaAssets:cw(ge),...(astrixTarget?{astrixTarget}:{})};return l("send"',
  ],
  [
    'const astrixFileKey=$.value?astrixFigmaChatFileKey():void 0;if(astrixFileKey!==void 0){if(!astrixFigmaChatMatches(astrixFileKey,He))return;ct.figmaFileKey=astrixFileKey}',
    'const astrixFileKey=ye?.astrixTarget?.fileKey??($.value?astrixFigmaChatFileKey():void 0);if(astrixFileKey!==void 0){if(!astrixFigmaChatMatches(astrixFileKey,He))return;ct.figmaFileKey=astrixFileKey;if(ye?.astrixTarget)ct.astrixTarget=ye.astrixTarget}',
  ],
  [
    'figmaContext:{fileKey:Y.context?.canvas?.figmaFileKey||Y.context?.figma?.[0]?.data?.figmaFileKey,schemaList:Y.context?.figma.map(Z)||[]}',
    'figmaContext:Y.context?.canvas?.astrixTarget??{fileKey:Y.context?.canvas?.figmaFileKey||Y.context?.figma?.[0]?.data?.figmaFileKey,schemaList:Y.context?.figma.map(Z)||[]}',
  ],
  [
    'placeholder:e.placeholder,"no-nl":!1,formatter:Rd',
    'placeholder:P(astrixSelectionView)?.placeholder||e.placeholder,"no-nl":!1,formatter:Rd',
  ],
  [
    'p("div",{class:he(["max-h-45vh relative mb-2 w-full cursor-text overflow-visible"',
    'P(astrixSelectionView)?(f(),x("div",{key:"astrix-figma-selection",class:"astrix-figma-selection","aria-label":"当前 Figma 选区"},['+
      'p("span",{class:"astrix-figma-selection-label",role:"status"},W(P(astrixSelectionView).hint),1),'+
      '(f(!0),x(be,null,Ue(P(astrixSelectionView).selected,node=>(f(),x("span",{key:node.id,class:"astrix-figma-chip",title:node.name},W(node.name),9,["title"]))),128)),'+
      'P(astrixSelectionView).more?(f(),x("span",{key:0,class:"astrix-figma-overflow"},"+"+P(astrixSelectionView).more,1)):G("",!0),'+
      'P(astrixSelectionView).action==="connect"?(f(),x("button",{key:1,type:"button",class:"astrix-figma-chat-action",onClick:()=>window.__astrixOpenFigmaPairing?.()},"连接当前稿件")):G("",!0),'+
      'P(astrixSelectionView).writeState==="disabled"?(f(),x("a",{key:2,href:"/__local/settings#allowFigmaWriteTools",target:"_blank",class:"astrix-figma-chat-action"},"写入设置")):G("",!0)'+
    '])):G("",!0),p("div",{class:he(["max-h-45vh relative mb-2 w-full cursor-text overflow-visible"',
  ],

  [
    'const Ae={...ne,figmaAssets:cw(ge),...(astrixTarget?{astrixTarget}:{})};return l("send"',
    'const Ae={...ne,figmaAssets:cw(ge),...(astrixTarget?{astrixTarget,design_figma:window.__astrixFigmaReferences(astrixTarget)}:{})};return l("send"',
  ],
  [
    'onClick:m=>a.$emit("attachment-item-click",u,d.data)',
    'onClick:m=>d.data?.astrixReference?window.__astrixFocusFigmaReference?.(d.data):a.$emit("attachment-item-click",u,d.data)',
  ],

  [
    'dn(window,"m0-local-figma-context",readAstrixBridge);',
    'dn(window,"m0-local-figma-context",readAstrixBridge);dn(window,"m0-figma-permission-mode-change",readAstrixBridge);',
  ],
  [
    'detail:"Bridge 已连接",tip:"当前 Figma 选区已同步。图层修改以插件执行回执为准。"',
    'detail:astrixSelectionView.value?.canWrite?"画布可编辑":"选区已同步",tip:"当前 Figma 选区已同步。图层修改以插件执行回执为准。"',
  ],
  [
    '"请在当前设计稿中连接 Astrix Figma Bridge 并选中图层":',
    '"请在当前设计稿中连接 Astrix Figma Bridge":',
  ],
  [
    'detail:astrixSelectionView.value?.canWrite?"画布可编辑":"选区已同步",tip:"当前 Figma 选区已同步。图层修改以插件执行回执为准。"',
    'detail:astrixSelectionView.value?.targetKind==="page"?"当前页面":astrixSelectionView.value?.canWrite?"画布可编辑":"选区已同步",tip:"修改与新建均以 Figma 插件执行回执为准。"',
  ],
  [
    'detail:"等待 Bridge 选区",tip:"请在当前设计稿中连接 Astrix Figma Bridge 并选中图层。"',
    'detail:"等待 Bridge",tip:"请在当前设计稿中连接 Astrix Figma Bridge。"',
  ],
  [
    'detail:astrixSelectionView.value?.targetKind==="page"?"当前页面":astrixSelectionView.value?.canWrite?"画布可编辑":"选区已同步",tip:"修改与新建均以 Figma 插件执行回执为准。"',
    'detail:astrixSelectionView.value?.source==="native-link"?(astrixSelectionView.value?.canWrite?"Codex MCP 就绪":"图层链接已引用"):astrixSelectionView.value?.targetKind==="page"?"当前页面":astrixSelectionView.value?.canWrite?"画布可编辑":"选区已同步",tip:astrixSelectionView.value?.source==="native-link"?"当前引用来自 Figma 图层链接。写入以 Codex MCP 的执行结果为准。":"修改与新建均以 Figma 插件执行回执为准。"',
  ],
  [
    'detail:"等待 Bridge",tip:"请在当前设计稿中连接 Astrix Figma Bridge。"',
    'detail:astrixSelectionView.value?.checkingNative?"核对图层链接":"等待 Bridge",tip:astrixSelectionView.value?.checkingNative?"正在验证当前 Figma 图层链接。":"请在当前设计稿中连接 Astrix Figma Bridge。"',
  ],
  [
    'Ws=j(0),Mn=j(!1),An=j(!0);',
    'Ws=j(0),Mn=j(!1),astrixModelImages=j(!0),astrixDesignImageUpload=E(()=>typeof window.__astrixUploadChatImage==="function"&&astrixSelectionView.value?.canAttachImage===true),An=E(()=>astrixModelImages.value||astrixDesignImageUpload.value);',
  ],
  [
    'An.value=L.isMultimodal,l("model-change",L)',
    'astrixModelImages.value=L.isMultimodal,l("model-change",L)',
  ],
  [
    'const ne=L.data.contentType==="application/pdf";if(ne)N=new Blob([L.data.file],{type:"application/pdf"});else try{const Ie=await x0(L.data.file);Ie.data.blobData&&(N=Ie.data.blobData)}catch{N=L.data.file}const ge=await e.uploadImage(L.data.fileName,N);',
    'const ne=L.data.contentType==="application/pdf",astrixImage=astrixDesignImageUpload.value&&L.data.contentType?.startsWith("image/");if(ne)N=new Blob([L.data.file],{type:"application/pdf"});else if(!astrixImage)try{const Ie=await x0(L.data.file);Ie.data.blobData&&(N=Ie.data.blobData)}catch{N=L.data.file}const ge=astrixImage?await window.__astrixUploadChatImage(L.data.fileName,N,L.data.contentType):await e.uploadImage(L.data.fileName,N);',
  ],
  [
    'const astrixFigmaChatFileKey=()=>window.__M0_LOCAL_RUNTIME__?',
    'const astrixCanAttachDesignAsset=()=>window.__astrixFigmaChatView?.()?.canAttachImage===true,astrixDesignAssetType=file=>astrixCanAttachDesignAsset()&&(["image/svg+xml","image/webp"].includes(file.type)?file.type:!file.type&&(/\\.svg$/i.test(file.name)?"image/svg+xml":/\\.webp$/i.test(file.name)?"image/webp":null));const astrixFigmaChatFileKey=()=>window.__M0_LOCAL_RUNTIME__?',
  ],
  [
    'l.accept=s.imageDisabled?".md,text/markdown":"image/jpeg,image/png,.md,text/markdown"',
    'l.accept=s.imageDisabled?".md,text/markdown":"image/jpeg,image/png,.md,text/markdown"+(astrixCanAttachDesignAsset()?",image/svg+xml,.svg,image/webp,.webp":"")',
  ],
  [
    'return!s.imageDisabled&&(k.type==="image/jpeg"||k.type==="image/png")?{type:"image",fileName:k.name,url:URL.createObjectURL(k),subTitle:Nr(k.size),file:k,contentType:k.type}',
    'return!s.imageDisabled&&(k.type==="image/jpeg"||k.type==="image/png"||astrixDesignAssetType(k))?{type:"image",fileName:k.name,url:URL.createObjectURL(k),subTitle:Nr(k.size),file:k,contentType:astrixDesignAssetType(k)||k.type}',
  ],
  [
    'function Pi(L){return L.type==="image/jpeg"||L.type==="image/png"||/\\.(png|jpe?g)$/i.test(L.name)}',
    'function Pi(L){return astrixDesignAssetType(L)||L.type==="image/jpeg"||L.type==="image/png"||/\\.(png|jpe?g)$/i.test(L.name)}',
  ],
  [
    'function _d(L){const N=L.type==="image/jpeg"||/\\.jpe?g$/i.test(L.name)?"image/jpeg":"image/png";',
    'function _d(L){const N=astrixDesignAssetType(L)||(L.type==="image/jpeg"||/\\.jpe?g$/i.test(L.name)?"image/jpeg":"image/png");',
  ],
  [
    'return f(),ae(d,{content:e.tooltip,position:"bottom",mini:""},{default:se(()=>[p("div",{class:he(["tools-action",{"cursor-not-allowed select-none opacity-30":e.disabled}])',
    'return f(),ae(d,{content:!s.imageDisabled&&astrixCanAttachDesignAsset()?"上传 JPG、PNG、SVG、静态 WebP 或 Markdown，单个不超过 3 MB":e.tooltip,position:"bottom",mini:""},{default:se(()=>[p("div",{class:he(["tools-action",{"cursor-not-allowed select-none opacity-30":e.disabled}])',
  ],
  [
    '(m,h)=>(f(),x("div",Oy,[p("div",Uy,[',
    '(m,h)=>{const astrixLayers=window.__astrixFigmaResultReferences?.(e.message.customEvents)||[];return(f(),x("div",Oy,[p("div",Uy,[',
  ],
  [
    'zt(m.$slots,"toolBarEnd",{},void 0,!0)],512),[[mn,n.value]])])]))}}),Gy=',
    'zt(m.$slots,"toolBarEnd",{},void 0,!0)],512),[[mn,n.value]]),'+
      'astrixLayers.length?(f(),x("details",{key:"astrix-figma-results",class:"astrix-figma-results",open:astrixLayers.length<=6},['+
      'p("summary",null,"Figma 结果图层 · "+astrixLayers.length,1),'+
      'p("div",{class:"astrix-figma-result-list"},[(f(!0),x(be,null,Ue(astrixLayers,node=>(f(),x("button",{key:node.fileKey+":"+node.nodeId,type:"button",class:"astrix-figma-chip",title:node.name,"aria-label":"定位图层 "+node.name,onClick:()=>window.__astrixFocusFigmaReference?.(node)},W(node.name),9,["aria-label","title"]))),128))])'+
    '])):G("",!0)])]))}}}),Gy=',
  ],
];

function hasPatchedOutput(source, output, remaining) {
  if(source.split(output).length===2)return true;
  for(const [before,after] of remaining){
    if(!output.includes(before))continue;
    output=output.replace(before,()=>after);
    if(source.split(output).length===2)return true;
  }
  return false;
}

export function patchFigmaChatEntry(source) {
  for (const [index, [before, after]] of patches.entries()) {
    // Existing installations may already include some or all follow-up transforms.
    if (hasPatchedOutput(source, after, patches.slice(index+1))) continue;
    if (source.split(before).length !== 2) {
      throw new Error('Recovered Figma composer changed; expected one occurrence of ' + before.slice(0, 100));
    }
    source = source.replace(before, () => after);
  }
  return source;
}
