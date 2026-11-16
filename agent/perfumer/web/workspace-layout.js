/* Pointer and keyboard layout controls; geometry stays inside the web viewport. */
(() => {
  const el=id=>document.getElementById(id),clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
  const read=key=>{try{return JSON.parse(localStorage.getItem(key));}catch{return null;}};
  const save=(key,value)=>{try{localStorage.setItem(key,JSON.stringify(value));}catch{}};
  const statusDock=el('taskStatusDock'),composer=el('inputrow'),chatColumn=el('chatcol');
  function fitStatusDock(){
    const chat=chatColumn.getBoundingClientRect(),input=composer.getBoundingClientRect();
    statusDock.style.setProperty('--task-status-available-height',Math.max(0,input.top-chat.top-28)+'px');
  }
  const statusResize=new ResizeObserver(fitStatusDock);statusResize.observe(composer);statusResize.observe(chatColumn);
  window.addEventListener('resize',fitStatusDock);fitStatusDock();
  let chartFrame;
  const fitCharts=()=>{cancelAnimationFrame(chartFrame);chartFrame=requestAnimationFrame(()=>relayoutCharts());};
  const divider=el('resultsDivider'),stage=el('stage'),splitKey='perfumer.workspace.split',savedSplit=read(splitKey);
  let split=Number.isFinite(savedSplit?.ratio)?clamp(savedSplit.ratio,.15,.85):.38;
  let stackedHeight=Number.isFinite(savedSplit?.height)?savedSplit.height:Math.max(280,innerHeight*.46),splitDrag=null;
  function geometry(){
    const box=stage.getBoundingClientRect(),stacked=box.width<640||innerWidth<=760;
    const extent=stacked?innerHeight:Math.max(1,box.width-8);
    return {stacked,extent,min:stacked?200:260,max:stacked?Math.max(200,innerHeight-100):Math.max(260,extent-320)};
  }
  function applySplit(){
    const g=geometry();document.body.classList.toggle('results-stacked',g.stacked);
    const value=g.stacked?clamp(stackedHeight,g.min,g.max):clamp(split*g.extent,g.min,g.max);
    stage.style.setProperty('--chat-width',value+'px');stage.style.setProperty('--chat-height',value+'px');
    divider.setAttribute('aria-orientation',g.stacked?'horizontal':'vertical');
    for(const [name,number] of Object.entries({min:g.min,max:g.max,now:value}))divider.setAttribute('aria-value'+name,String(Math.round(number)));
    divider.setAttribute('aria-valuetext',g.stacked?ui(`聊天区域高 ${Math.round(value)} 像素`,`Conversation height ${Math.round(value)} pixels`):ui(`聊天 ${Math.round(value/g.extent*100)}%，计算结果 ${100-Math.round(value/g.extent*100)}%`,`Conversation ${Math.round(value/g.extent*100)}%, Results ${100-Math.round(value/g.extent*100)}%`));
    fitCharts();
  }
  function updateSplit(value){const g=geometry();if(g.stacked)stackedHeight=clamp(value,g.min,g.max);else split=clamp(value,g.min,g.max)/g.extent;applySplit();}
  const persistSplit=()=>save(splitKey,{ratio:split,height:stackedHeight});
  divider.addEventListener('pointerdown',event=>{
    if(event.button!==0)return;event.preventDefault();const g=geometry();
    splitDrag={id:event.pointerId,start:g.stacked?event.clientY:event.clientX,value:Number(divider.getAttribute('aria-valuenow')),stacked:g.stacked};
    divider.setPointerCapture(event.pointerId);window.getSelection()?.removeAllRanges();document.body.classList.add('resizing-panels');
  });
  divider.addEventListener('pointermove',event=>{if(splitDrag?.id===event.pointerId)updateSplit(splitDrag.value+(splitDrag.stacked?event.clientY:event.clientX)-splitDrag.start);});
  const endSplit=()=>{if(!splitDrag)return;splitDrag=null;document.body.classList.remove('resizing-panels');persistSplit();fitCharts();};
  for(const event of ['pointerup','pointercancel','lostpointercapture'])divider.addEventListener(event,endSplit);
  divider.addEventListener('dblclick',()=>{split=.38;stackedHeight=Math.max(280,innerHeight*.46);applySplit();persistSplit();});
  divider.addEventListener('keydown',event=>{
    const g=geometry(),step=event.shiftKey?48:16;let value=Number(divider.getAttribute('aria-valuenow'));
    if(event.key==='Home')value=g.min;else if(event.key==='End')value=g.max;
    else if(event.key===(g.stacked?'ArrowUp':'ArrowLeft'))value-=step;
    else if(event.key===(g.stacked?'ArrowDown':'ArrowRight'))value+=step;else return;
    event.preventDefault();updateSplit(value);persistSplit();
  });
  new ResizeObserver(applySplit).observe(stage);applySplit();

  const card=el('settingsCard'),heading=card.querySelector('.dialog-heading'),resize=el('settingsResize');
  const boundsKey='perfumer.settings.bounds';let bounds=read(boundsKey),dialogDrag=null;
  function clampBounds(value){
    const margin=12,top=window.perfumerDesktop?44:12,maxWidth=Math.max(1,innerWidth-2*margin),maxHeight=Math.max(1,innerHeight-top-margin);
    const width=clamp(Number.isFinite(value?.width)?value.width:900,Math.min(340,maxWidth),maxWidth);
    const height=clamp(Number.isFinite(value?.height)?value.height:Math.min(800,innerHeight-70),Math.min(300,maxHeight),maxHeight);
    return {width,height,x:clamp(Number.isFinite(value?.x)?value.x:(innerWidth-width)/2,margin,innerWidth-margin-width),y:clamp(Number.isFinite(value?.y)?value.y:top+(maxHeight-height)/2,top,innerHeight-margin-height)};
  }
  function applyBounds(value=bounds){
    bounds=clampBounds(value);Object.assign(card.style,{left:bounds.x+'px',top:bounds.y+'px',width:bounds.width+'px',height:bounds.height+'px'});
    // Below this width the category sidebar would squeeze the fields; categories move above the content.
    card.classList.toggle('settings-compact',bounds.width<640);window.PerfumerSettingsTabs?.orient();
  }
  const persistBounds=()=>save(boundsKey,bounds);
  function beginDrag(event,mode){
    if(event.button!==0||mode==='move'&&event.target.closest('button,input,select,a'))return;
    event.preventDefault();applyBounds();dialogDrag={id:event.pointerId,mode,startX:event.clientX,startY:event.clientY,...bounds};
    event.currentTarget.setPointerCapture(event.pointerId);(mode==='move'?el('settingsTitle'):resize).focus({preventScroll:true});card.classList.add('adjusting');
  }
  heading.addEventListener('pointerdown',event=>beginDrag(event,'move'));
  resize.addEventListener('pointerdown',event=>beginDrag(event,'resize'));
  function move(event){
    const d=dialogDrag;if(d?.id!==event.pointerId)return;const dx=event.clientX-d.startX,dy=event.clientY-d.startY;
    if(d.mode==='move')applyBounds({...d,x:d.x+dx,y:d.y+dy});
    else applyBounds({...d,width:Math.min(innerWidth-12-d.x,d.width+dx),height:Math.min(innerHeight-12-d.y,d.height+dy)});
  }
  function endDrag(){if(!dialogDrag)return;dialogDrag=null;card.classList.remove('adjusting');persistBounds();}
  for(const node of [heading,resize])for(const [event,handler] of [['pointermove',move],['pointerup',endDrag],['pointercancel',endDrag],['lostpointercapture',endDrag]])node.addEventListener(event,handler);
  for(const [node,mode] of [[el('settingsTitle'),'move'],[resize,'resize']])node.addEventListener('keydown',event=>{
    const delta={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
    if(event.key==='Home'){event.preventDefault();applyBounds(null);persistBounds();return;}
    if(!delta)return;event.preventDefault();const step=event.shiftKey?32:8;
    applyBounds(mode==='move'?{...bounds,x:bounds.x+delta[0]*step,y:bounds.y+delta[1]*step}:{...bounds,width:Math.min(innerWidth-12-bounds.x,bounds.width+delta[0]*step),height:Math.min(innerHeight-12-bounds.y,bounds.height+delta[1]*step)});persistBounds();
  });
  heading.addEventListener('dblclick',event=>{if(event.target.closest('button'))return;applyBounds(null);persistBounds();});
  window.addEventListener('resize',()=>{endDrag();endSplit();applyBounds();persistBounds();applySplit();});applyBounds();
  window.PerfumerWorkspace={clampSettings:applyBounds,refreshLabels(){
    divider.title=ui('拖动或按方向键调整聊天与计算结果；Home / End 到达边界','Drag or use arrow keys to resize conversation and Results; Home / End reach bounds');divider.setAttribute('aria-label',ui('调整聊天与计算结果大小','Resize conversation and Results'));
    el('settingsTitle').title=ui('拖动或按方向键移动设置；Home 重置位置','Drag or use arrow keys to move Settings; Home resets its position');
    resize.title=ui('拖动或按方向键调整设置大小；Home 重置','Drag or use arrow keys to resize Settings; Home resets');resize.setAttribute('aria-label',ui('调整设置窗口大小','Resize Settings window'));applySplit();
  }};window.PerfumerWorkspace.refreshLabels();
})();
