// The materialized Bridge and the official Figma tool run this same factory.
// Keep its dependencies inside the factory so both can use the checked-in code.
export function createMotionRuntime(){
  const keyframeLimit=64;
  const maxDuration=120;
  const rules={OPACITY:[0,1],TRANSLATION_X:[-10000,10000],TRANSLATION_Y:[-10000,10000],ROTATION:[-3600,3600],SCALE_XY:[0.01,10]};
  const easings=['LINEAR','EASE_IN','EASE_OUT','EASE_IN_AND_OUT','HOLD'];
  const incompatible={TRANSLATION_X:['TRANSLATION_XY'],TRANSLATION_Y:['TRANSLATION_XY'],SCALE_XY:['SCALE_X','SCALE_Y']};

  function validFrames(frames,min,max){
    return Array.isArray(frames)&&frames.length>=1&&frames.length<=keyframeLimit&&frames.every((frame,index)=>
      frame&&Number.isFinite(frame.time)&&frame.time>=0&&frame.time<=maxDuration&&
      (!index||frame.time>frames[index-1].time)&&
      Number.isFinite(frame.value)&&frame.value>=min&&frame.value<=max&&easings.includes(frame.easing));
  }

  function presetTracks(value){
    if(!Array.isArray(value)||!value.length||value.length>Object.keys(rules).length)return null;
    const output=[];
    for(const track of value){
      const field=track?.field;
      if(!Object.hasOwn(rules,field)||output.some(item=>item.field===field)||
          !validFrames(track.keyframes,...rules[field]))return null;
      output.push({field,keyframes:track.keyframes.map(({time,value,easing})=>({time,value,easing}))});
    }
    return output;
  }

  function supports(node){
    if(!node||node.type==='PAGE'||node.type==='DOCUMENT'||node.removed)return false;
    try{
      return typeof node.applyManualKeyframeTrack==='function'&&Array.isArray(node.timelines)&&
        Boolean(node.manualKeyframeTracks&&typeof node.manualKeyframeTracks==='object');
    }catch{return false;}
  }

  function readMotion(node){
    if(!node||node.type==='PAGE'||node.type==='DOCUMENT'||node.removed)return {status:'invalid-target'};
    let raw,timelines,styleCount,writeCapable;
    try{
      raw=node.manualKeyframeTracks;
      timelines=node.timelines;
      const styles=node.animationStyles;
      styleCount=Array.isArray(styles)?styles.length:-1;
      writeCapable=typeof node.applyManualKeyframeTrack==='function';
    }catch(error){
      if(/not (?:a )?supported API/i.test(String(error?.message)))return {status:'unavailable'};
      throw error;
    }
    if(!raw||typeof raw!=='object'||!Array.isArray(timelines))return {status:'unavailable'};

    let insideFrame=false,locked=Boolean(node.locked);
    for(let parent=node.parent;parent&&parent.type!=='PAGE';parent=parent.parent){
      if(parent.type==='FRAME')insideFrame=true;
      if(parent.locked)locked=true;
    }
    const blocked=Object.keys(raw).filter(field=>!Object.hasOwn(rules,field)&&raw[field]&&
      Object.keys(raw[field]).length>0).sort();
    const tracks=[];
    const trackIdentity=[];
    for(const [field,[min,max]] of Object.entries(rules)){
      const track=raw[field];
      if(!track)continue;
      const frames=Array.isArray(track.keyframes)&&track.keyframes.length<=keyframeLimit
        ? track.keyframes.map(key=>({time:key.timelinePosition,value:key.value?.type==='FLOAT'?key.value.value:null,
          easing:(key.easing??{type:'LINEAR'}).type})) : null;
      if(!validFrames(frames,min,max)){
        blocked.push(field);
        continue;
      }
      tracks.push({field,keyframes:frames});
      trackIdentity.push([field,track.id??null,track.baseValue??null,track.keyframes.map(item=>item.id??null)]);
    }
    const timeline=timelines[0];
    // Figma may return this placeholder for nodes without an editable timeline.
    const validTimeline=timeline&&typeof timeline.id==='string'&&timeline.id&&timeline.id!=='-1:-1'&&
      Number.isFinite(timeline.duration)&&timeline.duration>=0
      ? {id:timeline.id,duration:timeline.duration} : null;
    const canAnimate=Boolean(validTimeline&&(insideFrame||node.type!=='FRAME'));
    return {status:'ready',id:node.id,name:String(node.name||'').slice(0,200),type:node.type,
      parentId:node.parent?.id??null,canAnimate,locked,writeCapable,blocked,tracks,trackIdentity,styleCount,timeline:validTimeline};
  }

  function identity(state){
    const fields=[state.id,state.type,state.parentId,state.canAnimate,state.locked,state.writeCapable,state.blocked,
      state.tracks,state.trackIdentity,state.styleCount,state.timeline];
    // JSON transports may reorder object properties between verification calls.
    return JSON.stringify(fields,(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])) : value);
  }

  function tracksMatch(expected,actual){
    return expected.every(track=>{
      const actualFrames=actual.find(item=>item.field===track.field)?.keyframes;
      return actualFrames?.length===track.keyframes.length&&track.keyframes.every((frame,index)=>
        Math.abs(frame.time-actualFrames[index].time)<=0.0001&&Math.abs(frame.value-actualFrames[index].value)<=0.0001&&
        (index===0||frame.easing===actualFrames[index].easing));
    });
  }

  function execute(node,{pageId,preset,expected}={}){
    if(node&&pageId){
      let page=node;
      while(page&&page.type!=='PAGE')page=page.parent;
      if(page?.id!==pageId)return {status:'changed-scope'};
    }
    const current=readMotion(node);
    if(current.status!=='ready'||preset===undefined)return current;
    const tracks=presetTracks(preset);
    if(!tracks)return {status:'incompatible'};
    if(identity(current)!==expected)return {status:'changed'};
    if(!current.writeCapable)return {status:'unavailable'};
    if(!current.canAnimate||current.locked)return {status:'invalid-target'};
    for(const track of tracks){
      if(current.blocked.includes(track.field)||(incompatible[track.field]||[]).some(field=>current.blocked.includes(field)))
        return {status:'incompatible'};
    }
    const requiredDuration=Math.max(...tracks.map(track=>track.keyframes.at(-1).time));
    const extendsTimeline=current.timeline.duration<requiredDuration;
    if(extendsTimeline&&typeof node.setTimelineDuration!=='function')return {status:'unavailable'};
    for(const track of tracks){
      const existing=node.manualKeyframeTracks[track.field];
      const keyframes=track.keyframes.map(frame=>({
        timelinePosition:frame.time,value:{type:'FLOAT',value:frame.value},easing:{type:frame.easing},
      }));
      node.applyManualKeyframeTrack({type:'PROPERTY',name:track.field},{
        ...(existing&&{id:existing.id,baseValue:existing.baseValue}),keyframes,
      });
    }
    if(extendsTimeline)node.setTimelineDuration(current.timeline.id,requiredDuration);
    const updated=readMotion(node);
    if(updated.status!=='ready'||!updated.timeline||
      updated.timeline.duration+0.0001<requiredDuration||!tracksMatch(tracks,updated.tracks)){
      throw new Error('Figma 尚未确认当前图层的动效结果，请回到画布核对。');
    }
    const mutatedNodeIds=extendsTimeline&&current.timeline.id!==node.id?[node.id,current.timeline.id]:[node.id];
    return {...updated,applied:true,mutatedNodeIds};
  }

  return {supports,presetTracks,identity,tracksMatch,execute};
}
