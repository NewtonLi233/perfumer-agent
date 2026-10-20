/* Atomic displacement is supplied by the backend; no browser-side image matching. */
(() => {
  const el=id=>document.getElementById(id);
  const text=(zh,en)=>uiLanguage==='zh'?chineseText(zh):en;
  const finite=Number.isFinite;
  const vector=value=>Array.isArray(value)&&value.length===3&&value.every(finite);
  const xyz=value=>({x:value[0],y:value[1],z:value[2]});
  const fmt=value=>{
    const number=Number(value);
    return number===0?'0':Math.abs(number)<1e-6?number.toExponential(5):number.toFixed(6);
  };
  const tick=value=>{
    const number=Number(value);
    if(number===0)return '0';
    return Math.abs(number)<1e-3||Math.abs(number)>=1e4?
      Number(number.toPrecision(3)).toExponential():String(Number(number.toPrecision(4)));
  };
  let motion, stageId='total', scale=1, selected=null, viewer=null, chart=null, rows=new Map();
  let drawnStage=null, initialView=null;
  const visible=()=>el('p-motion').classList.contains('on')&&el('motion-view').clientWidth>0&&el('motion-view').clientHeight>0;

  function validStage(stage){
    return ['total','ai','qe'].includes(stage?.id)&&Array.isArray(stage.atoms)&&stage.atoms.length>0&&
      stage.n_atoms===stage.atoms.length&&new Set(stage.atoms.map(atom=>atom.index)).size===stage.atoms.length&&
      stage.atoms.every(atom=>Number.isSafeInteger(atom.index)&&atom.index>0&&/^[A-Z][a-z]?$/.test(atom.element)&&
        vector(atom.start_cart_A)&&vector(atom.end_cart_A)&&vector(atom.end_unwrapped_cart_A)&&
        vector(atom.displacement_cart_A)&&vector(atom.unit_direction_cart)&&finite(atom.displacement_A)&&atom.displacement_A>=0)&&
      ['max_displacement_A','mean_displacement_A','rms_displacement_A'].every(key=>finite(stage.summary?.[key])&&stage.summary[key]>=0);
  }
  function stages(){
    if(motion?.version!==1||motion.available!==true||motion.unit!=='angstrom'||
      motion.method!=='minimum_image_fixed_cell'||!Array.isArray(motion.stages))return [];
    return motion.stages.filter(validStage);
  }
  function current(){return stages().find(stage=>stage.id===stageId)||stages()[0];}
  function stageName(stage){
    if(stage.id==='ai')return text('Perfumer relax model v1.0：本次起点 → 模型末态','Perfumer relax model v1.0: run start → model endpoint');
    if(stage.id==='qe')return text('Quantum ESPRESSO：模型末态 → QE 末态','Quantum ESPRESSO: model endpoint → QE endpoint');
    return stage.target==='qe_final'?text('全程：本次弛豫起点 → QE 末态','Total: current run start → QE endpoint'):
      text('全程：本次弛豫起点 → 模型末态','Total: current run start → model endpoint');
  }
  function option(select,label,value){
    const item=document.createElement('option');item.value=String(value);item.textContent=label;select.appendChild(item);
  }
  function resetViewer(){
    if(viewer){viewer.removeAllModels();viewer.removeAllShapes();viewer.removeAllLabels();viewer.render();}
    drawnStage=null;initialView=null;
  }
  function clearChart(){if(chart){chart.dispose();chart=null;}el('motion-chart').replaceChildren();}
  function labels(){
    el('motion-tab-title').textContent=text('原子位移','Atomic displacement');
    el('motion-description').textContent=text(
      '比较弛豫初末态与最邻近周期位移；不是分子动力学轨迹。',
      'Initial and final positions with minimum-image displacements; not a molecular dynamics trajectory.');
    el('motion-stage-label').textContent=text('比较阶段','Stage');
    el('motion-scale-label').textContent=text('箭头倍率','Arrow scale');
    el('motion-atom-label').textContent=text('标记原子','Label atom');
    el('motion-reset').textContent=text('重置视角','Reset view');
    el('motion-view-note').textContent=text(
      '半透明：初态；实心：末态；橙色箭头：位移。拖动旋转，滚轮缩放，点选原子或表格行显示编号。',
      'Transparent: initial. Solid: final. Orange arrows: displacement. Drag to rotate, scroll to zoom, select an atom or row to label it.');
    el('motion-table-note').textContent=text(
      '真实位移单位 Å，方向为笛卡尔单位向量；零位移无方向。QE 极小位移可能来自打印精度。',
      'Actual displacement in Å; directions are Cartesian unit vectors. Zero displacement has no direction. Tiny QE displacements may reflect print precision.');
    el('motion-scale-note').textContent=text(
      `仅箭头长度放大 ${scale}×；原子位置、数值与曲线保持真实尺度。`,
      `Arrows only: ${scale}×. Positions, values and curves retain their actual scale.`);
  }
  function unavailable(){
    el('motion-content').hidden=true;el('motion-empty').hidden=false;el('motion-description').hidden=true;
    let message=motion===undefined?text('完成结构弛豫后，可在此查看原子位移。','Atomic displacements appear here after a structure relaxation.'):
      motion===null?text('历史结果未记录原子位移，需要从保存的初末态结构补算。','This historical result did not record atomic displacements. Recompute them from the saved initial and final structures.'):
      text('当前结果无法进行可靠的逐原子位移比较。请查看保存的结构或重新计算。','This result cannot support a reliable per-atom displacement comparison. Review the saved structures or recompute it.');
    const reasons={
      atom_count_mismatch:['初末态原子数量不一致。','The initial and final atom counts differ.'],
      species_mismatch:['初末态元素顺序不一致。','The initial and final element order differs.'],
      element_order_mismatch:['初末态元素顺序不一致。','The initial and final element order differs.'],
      cell_changed:['晶胞发生变化，当前固定晶胞比较方法不适用。','The cell changed; the fixed-cell comparison method does not apply.'],
      cell_mismatch:['晶胞发生变化，当前固定晶胞比较方法不适用。','The cell changed; the fixed-cell comparison method does not apply.'],
      pbc_mismatch:['初末态的周期边界条件不一致。','The initial and final periodic boundary conditions differ.'],
      qe_geometry_unavailable:['缺少与 QE 结果对应的末态坐标。','Endpoint coordinates corresponding to the QE result are unavailable.'],
      missing_initial_structure:['缺少保存的初态结构。','The saved initial structure is missing.'],
      missing_final_structure:['缺少保存的末态结构。','The saved final structure is missing.'],
    };
    if(reasons[motion?.reason])message+=' '+text(...reasons[motion.reason]);
    el('motion-empty').textContent=message;
    resetViewer();clearChart();rows.clear();
  }
  function focusAtom(index){
    const stage=current(),atom=stage?.atoms.find(value=>value.index===index);
    selected=atom?atom.index:null;el('motion-atom').value=selected===null?'':String(selected);
    for(const [key,row] of rows)row.classList.toggle('motion-selected',key===selected);
    if(viewer){
      viewer.removeAllLabels();
      if(atom)viewer.addLabel(`${atom.element} #${atom.index}`,{position:xyz(atom.end_unwrapped_cart_A),
        backgroundColor:'#ffffff',backgroundOpacity:.96,fontColor:'#39424c',borderColor:'#d7dce1',borderThickness:1,fontSize:16,inFront:true});
      viewer.render();
    }
  }
  function modelXYZ(stage,key){
    return [String(stage.n_atoms),'atomic displacement',...stage.atoms.map(atom=>`${atom.element} ${atom[key].join(' ')}`)].join('\n');
  }
  function drawArrows(){
    const stage=current();if(!viewer||!stage)return;
    viewer.removeAllShapes();
    for(const atom of stage.atoms){
      if(atom.displacement_A<=1e-10)continue;
      viewer.addArrow({start:xyz(atom.start_cart_A),
        end:xyz(atom.start_cart_A.map((value,axis)=>value+atom.displacement_cart_A[axis]*scale)),
        radius:Math.min(.035,atom.displacement_A*scale*.08),radiusRatio:2.6,mid:.75,color:'#D46A2C',opacity:.92});
    }
    viewer.render();
  }
  function drawViewer(){
    const stage=current();if(!stage||!visible())return;
    if(!window.$3Dmol){el('motion-view').textContent=text('三维查看器未能加载；下方仍显示位移数据。','The 3D viewer could not load; displacement data remain available below.');return;}
    try{
      if(!viewer){
        el('motion-view').replaceChildren();
        viewer=window.$3Dmol.createViewer(el('motion-view'),{backgroundColor:'#ffffff',backgroundAlpha:1,antialias:true,disableFog:true});
        viewer.setViewStyle({style:''});
      }
      if(drawnStage!==stage){
        resetViewer();
        for(const [key,opacity] of [['start_cart_A',.25],['end_unwrapped_cart_A',1]]){
          const model=viewer.addModel(modelXYZ(stage,key),'xyz');
          const colorscheme={prop:'elem',map:window.$3Dmol.elementColors.Jmol};
          model.setStyle({},{sphere:{scale:.32,opacity,colorscheme},stick:{radius:.10,opacity,colorscheme}});
          model.selectedAtoms({}).forEach((atom,index)=>{atom.motionIndex=stage.atoms[index]?.index;});
          model.setHoverable({},true,atom=>focusAtom(atom.motionIndex),()=>{});
          model.setClickable({},true,atom=>focusAtom(atom.motionIndex));
        }
        drawnStage=stage;viewer.zoomTo();
        // Begin from an absolute orientation so stage switches do not compound rotation.
        const view=viewer.getView();view.splice(4,4,0,0,0,1);viewer.setView(view);
        viewer.rotate(55,'x');viewer.rotate(25,'y');initialView=viewer.getView().slice();
      }
      drawArrows();focusAtom(selected);viewer.resize();viewer.render();
    }catch(error){
      el('motion-view-note').textContent=text('三维视图不可用；请使用下方逐原子位移表。','The 3D view is unavailable; use the per-atom displacement table below.');
      console.warn('Atomic displacement viewer:',error);
    }
  }
  function drawTable(stage){
    const head=el('motion-table-head'),body=el('motion-table-body');head.replaceChildren();body.replaceChildren();rows=new Map();
    const header=document.createElement('tr');
    for(const title of [text('原子','Atom'),'Δx (Å)','Δy (Å)','Δz (Å)',text('位移 (Å)','Magnitude (Å)'),text('方向 (x, y, z)','Direction (x, y, z)')]){
      const cell=document.createElement('th');cell.textContent=title;header.appendChild(cell);
    }
    head.appendChild(header);const select=el('motion-atom');select.replaceChildren();option(select,text('不标记','No label'),'');
    for(const atom of stage.atoms){
      option(select,`${atom.index} · ${atom.element}`,atom.index);
      const row=document.createElement('tr');row.tabIndex=0;row.setAttribute('aria-label',text(`标记原子 ${atom.index}`,`Label atom ${atom.index}`));
      const direction=atom.displacement_A<=1e-10?'—':atom.unit_direction_cart.map(value=>Number(value).toFixed(4)).join(', ');
      for(const value of [`${atom.index} · ${atom.element}`,...atom.displacement_cart_A.map(fmt),fmt(atom.displacement_A),direction]){
        const cell=document.createElement('td');cell.textContent=value;row.appendChild(cell);
      }
      row.title=text('原始末态坐标 (Å)：','Original endpoint coordinates (Å): ')+atom.end_cart_A.map(fmt).join(', ');
      row.onmouseenter=row.onclick=()=>focusAtom(atom.index);
      row.onkeydown=event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();focusAtom(atom.index);}};
      rows.set(atom.index,row);body.appendChild(row);
    }
    select.value=selected===null?'':String(selected);
  }
  function drawTrend(){
    clearChart();
    const valid=(Array.isArray(motion?.trend)?motion.trend:[]).filter(point=>['ai','qe'].includes(point?.phase)&&finite(point.step)&&
      ['rms_displacement_A','max_displacement_A'].every(key=>finite(point[key])&&point[key]>=0));
    const phases=(stageId==='total'?['ai','qe']:[stageId]).map(phase=>({phase,
      points:valid.filter(point=>point.phase===phase).sort((a,b)=>a.step-b.step)})).filter(value=>value.points.length);
    const recorded=motion?.trajectory_available===true&&phases.length>0;
    el('motion-chart').hidden=!recorded;
    if(!recorded){
      el('motion-trend-note').textContent=text(
        '仅有初末态，没有中间帧；未插值还原路径。',
        'Endpoints only; no intermediate frames or interpolated path.');
      return;
    }
    el('motion-trend-note').textContent=text(
      '各阶段相对自身初态。仅连接实际记录点，连线不代表连续轨迹。',
      'Each phase uses its own initial positions. Lines join recorded points, not a continuous trajectory.');
    if(!window.echarts){el('motion-chart').textContent=text('曲线组件未能加载；原始数据仍保存在结果中。','The chart component could not load; recorded data remain in the result.');return;}
    if(!visible())return;
    const phaseHeight=360;
    el('motion-chart').style.height=`${phases.length*phaseHeight}px`;
    chart=window.echarts.init(el('motion-chart'),null,{useDirtyRect:false});
    const grids=[],axes=[],yAxes=[],series=[],titles=[],legends=[],seriesLabels=new Map();
    phases.forEach(({phase,points},index)=>{
      const phaseName=phase==='ai'?text('Perfumer relax model v1.0','Perfumer relax model v1.0'):'Quantum ESPRESSO',baseColor=phase==='ai'?'#2F6FEB':'#2E7D46';
      const top=index*phaseHeight,legendData=[];
      titles.push({text:phaseName,left:'center',top,textStyle:{fontSize:16,fontWeight:600,color:'#39424c'}});
      // Give each phase its own short legend; long series names must never wrap into the plot.
      legends.push({data:legendData,top:top+30,left:'center',itemWidth:24,itemHeight:10,itemGap:24,
        textStyle:{fontSize:15,color:'#555'},formatter:name=>seriesLabels.get(name)?.label||name});
      grids.push({left:92,right:24,top:top+88,height:210});
      axes.push({type:'value',gridIndex:index,min:'dataMin',max:'dataMax',minInterval:1,splitNumber:4,nameLocation:'middle',nameGap:32,axisLabel:{fontSize:15,color:'#666',hideOverlap:true},nameTextStyle:{fontSize:15,color:'#666'},
        name:phase==='ai'?text('模型优化步','Model optimization step'):text('QE 能量评估序号','QE energy evaluation index')});
      yAxes.push({type:'value',gridIndex:index,name:text('位移 (Å)','Displacement (Å)'),nameLocation:'middle',nameGap:72,min:0,splitNumber:3,
        axisLabel:{fontSize:15,color:'#666',formatter:tick,hideOverlap:true},nameTextStyle:{fontSize:15,color:'#666'},splitLine:{lineStyle:{color:'#ededed'}}});
      for(const [key,name,dashed] of [['rms_displacement_A',text('均方根','RMS'),false],['max_displacement_A',text('最大','Maximum'),true]]){
        const seriesName=`${phaseName} · ${name}`;legendData.push(seriesName);
        seriesLabels.set(seriesName,{label:name,phaseName,phase});
        series.push({name:seriesName,type:'line',xAxisIndex:index,yAxisIndex:index,
          smooth:false,connectNulls:false,showSymbol:true,symbolSize:5,lineStyle:{color:baseColor,width:2,type:dashed?'dashed':'solid'},
          itemStyle:{color:baseColor},data:points.map(point=>[point.step,point[key]])});
      }
    });
    chart.setOption({animation:false,textStyle:{fontSize:15},title:titles,legend:legends,grid:grids,xAxis:axes,yAxis:yAxes,
      tooltip:{trigger:'axis',confine:true,textStyle:{fontSize:15},formatter:items=>{
        const values=(Array.isArray(items)?items:[items]).filter(item=>Array.isArray(item.value)&&finite(item.value[0])&&finite(item.value[1])&&seriesLabels.has(item.seriesName));
        if(!values.length)return '';
        const first=values[0],meta=seriesLabels.get(first.seriesName),stepName=meta.phase==='qe'?text('评估','Evaluation'):text('优化步','Step');
        return [`${meta.phaseName} · ${stepName} ${first.value[0]}`,...values.filter(item=>seriesLabels.get(item.seriesName).phase===meta.phase)
          .map(item=>`${seriesLabels.get(item.seriesName).label}: ${fmt(item.value[1])} Å`)].join('<br>');
      }},series});
  }
  function render(){
    labels();const available=stages();
    if(!available.length){unavailable();return;}
    const stage=current();stageId=stage.id;
    el('motion-empty').hidden=true;el('motion-content').hidden=false;el('motion-description').hidden=false;
    const select=el('motion-stage');select.replaceChildren();available.forEach(value=>option(select,stageName(value),value.id));select.value=stageId;
    el('motion-scale').value=String(scale);
    el('motion-status').textContent=stageName(stage)+' · '+(stage.verified===true?
      text('末态已通过 QE 收敛验证','Endpoint convergence verified by QE'):
      text('候选末态（未经 QE 收敛验证）','Candidate endpoint (not verified by QE)'));
    el('motion-status').style.color=stage.verified===true?'var(--ok)':'var(--warn)';
    const summary=el('motion-summary');summary.replaceChildren();
    for(const [name,value] of [[text('均方根','RMS'),stage.summary.rms_displacement_A],[text('最大','Maximum'),stage.summary.max_displacement_A],[text('平均','Mean'),stage.summary.mean_displacement_A]]){
      const item=document.createElement('span');item.textContent=`${name}: ${fmt(value)} Å`;summary.appendChild(item);
    }
    drawTable(stage);drawTrend();
    if(visible())drawViewer();
  }
  function setResult(result){motion=result;stageId='total';scale=1;selected=null;resetViewer();render();}
  function resize(){if(visible()){
    if(!drawnStage)drawViewer();
    if(!chart)drawTrend();
    if(viewer){viewer.resize();viewer.render();}chart?.resize();
  }}
  el('motion-stage').onchange=()=>{stageId=el('motion-stage').value;selected=null;render();};
  el('motion-scale').onchange=()=>{const next=Number(el('motion-scale').value);scale=[1,5,20,100].includes(next)?next:1;labels();drawArrows();};
  el('motion-atom').onchange=()=>focusAtom(el('motion-atom').value===''?null:Number(el('motion-atom').value));
  el('motion-reset').onclick=()=>{if(viewer&&initialView){viewer.setView(initialView.slice());viewer.render();}};
  window.perfumerMotionResult=setResult;
  window.perfumerMotionClear=()=>setResult(undefined);
  window.perfumerMotionLanguageChanged=render;
  window.perfumerMotionResize=resize;
  window.perfumerMotionShow=()=>{drawTrend();drawViewer();resize();};
  setResult(typeof lastMotion==='undefined'?undefined:lastMotion);
})();
