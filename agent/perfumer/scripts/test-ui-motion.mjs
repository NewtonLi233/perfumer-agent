/** Lightweight tests of the real displacement UI, with no scientific computation. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {test} from 'node:test';

const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const scripts=[...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
const app=scripts.find(match=>! /\bsrc\s*=/i.test(match[1])&&/^\s*const \$=/.test(match[2]))?.[2];
const module=fs.readFileSync(new URL('../web/motion.js',import.meta.url),'utf8');
assert(app);new vm.Script(app);new vm.Script(module);
const toolHandler=app.slice(app.indexOf('function resultStatus('),app.indexOf('/* ---------- event stream handling'));
// Result-only imported histories now create their original tool disclosure.
// Load those real helpers too, rather than replacing that production path.
const toolSteps=app.slice(app.indexOf('function addToolStep('),app.indexOf('/* ---------- tabs'));
const followScroll=app.slice(app.indexOf('function nearLatest('),app.indexOf('function addUser('));
const modelLabels=app.slice(app.indexOf('function bandModelLabel('),app.indexOf('function renderBandProvenance('));
const clearArtifacts=app.slice(app.indexOf('function clearArtifacts('),app.indexOf('function newChat('));
const plain=value=>JSON.parse(JSON.stringify(value));

function harness({language='zh',visible=true,initial}={}){
  const nodes=new Map(),viewers=[],charts=[],warnings=[];
  let activePane='p-motion';
  function node(tag='div'){
    const classes=new Set();let content='';
    return {tagName:tag.toUpperCase(),children:[],style:{},dataset:{},hidden:false,value:'',attributes:{},clientWidth:640,clientHeight:360,
      classList:{add:key=>classes.add(key),remove:key=>classes.delete(key),contains:key=>classes.has(key),
        toggle(key,on){if(on??!classes.has(key))classes.add(key);else classes.delete(key);}},
      get textContent(){return content;},set textContent(value){content=String(value);this.children=[];},
      get innerHTML(){return content;},set innerHTML(value){content=String(value);this.children=[];},
      get childElementCount(){return this.children.length;},append(...children){this.children.push(...children);},appendChild(child){this.children.push(child);return child;},replaceChildren(...children){this.children=children;content='';},
      setAttribute(key,value){this.attributes[key]=value;},querySelectorAll(){return [];},querySelector(selector){return get(selector);},remove(){},
      click(){return this.onclick?.();}};
  }
  const get=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);};
  if(visible)get('p-motion').classList.add('on');
  const mol={elementColors:{Jmol:{Se:0xffa100,W:0x2194d6}},createViewer(host,config){
    const viewer={host,config,models:[],arrows:[],labels:[],renders:0,resizes:0,zooms:0,rotations:[],view:[0,0,0,20,0,0,0,1],
      setViewStyle(style){this.viewStyle=style;},
      addModel(source,format){const count=Number(source.split('\n')[0]);
        const model={source,format,atoms:Array.from({length:count},(_,index)=>({index})),
          setStyle(selection,style){this.style=style;},selectedAtoms(){return this.atoms;},
          setHoverable(selection,value,hover,unhover){this.hover=hover;this.unhover=unhover;},
          setClickable(selection,value,click){this.click=click;}};
        this.models.push(model);return model;},
      addArrow(spec){this.arrows.push(plain(spec));},addLabel(label,spec){this.labels.push({label,spec:plain(spec)});},
      removeAllModels(){this.models=[];},removeAllShapes(){this.arrows=[];},removeAllLabels(){this.labels=[];},
      getView(){return this.view.slice();},setView(view){this.view=Array.from(view);},
      rotate(angle,axis){this.rotations.push([angle,axis]);this.view[axis==='x'?4:5]+=angle;},
      zoomTo(){this.zooms++;},render(){this.renders++;},resize(){this.resizes++;}};
    viewers.push(viewer);return viewer;
  }};
  const echarts={init(host){const chart={host,disposed:false,resizes:0,
    setOption(option){this.option=option;},dispose(){this.disposed=true;},resize(){this.resizes++;}};charts.push(chart);return chart;}};
  const window={$3Dmol:mol,echarts};
  const context=vm.createContext({window,crypto:webcrypto,document:{getElementById:get,createElement:node},
    localStorage:{setItem(){}},Option:class{constructor(text,value){this.text=text;this.value=value;}},downloadLabel:value=>value,prettyName:value=>value,
    console:{warn:(...args)=>warnings.push(args)},initial,language,chineseText:value=>value,
    $:selector=>get(selector.replace(/^#/,'')),msgs:node(),
    drawRelax(){},drawBand(){},drawStruct3D(){},updateStructTable(){},openArtifacts(){},closeArtifactsPanel(){},clearStructureView(){},stopStream(){},agentEl:null,agentAcc:'',
    activateResultPane(id){activePane=id;get('p-motion').classList.toggle('on',id==='p-motion');},activeResultPane:()=>activePane,persistedSessions:new Set(),
    showPane(id){get('p-motion').classList.toggle('on',id==='p-motion');if(id==='p-motion')window.perfumerMotionShow?.();},
  });
  vm.runInContext(fs.readFileSync(new URL('../web/result-store.js',import.meta.url),'utf8'),context);context.PerfumerResultStore=context.window.PerfumerResultStore;
  vm.runInContext("let resultStore=PerfumerResultStore.create('fixture'),selectedResult=null,resultPaneSelections={},curSession='fixture',_mol=null;",context);
  vm.runInContext("let replyLanguage=language,uiLanguage=language,lastMotion=initial,lastRelax=null,lastBand=null,lastStruct=null;let _bandChart=null,_relaxChart=null;const openTools={};let looseLog=null;const currentConfig={band_smoothing:true};const ui=(zh,en)=>uiLanguage==='zh'?zh:en;",context);
  vm.runInContext(module,context);vm.runInContext(followScroll+'\n'+toolSteps+'\n'+modelLabels+'\n'+toolHandler+'\n'+clearArtifacts,context);
  return {get,window,context,viewers,charts,warnings,run:code=>vm.runInContext(code,context),
    set:result=>window.perfumerMotionResult(result),
    change(id,value){get(id).value=String(value);get(id).onchange();},
    show(){get('p-motion').classList.add('on');window.perfumerMotionShow();},
    tool(event){context.event=event;vm.runInContext('handleToolResult(event)',context);},
  };
}
function stage(id='total',verified=true){
  const length=Math.sqrt(.17);
  return {id,target:id==='ai'?'ai_final':'qe_final',verified,n_atoms:2,cell:[[10,0,0],[0,10,0],[0,0,20]],pbc:[true,true,false],
    summary:{max_displacement_A:length,mean_displacement_A:length/2,rms_displacement_A:length/Math.sqrt(2),max_atom_index:1},
    atoms:[{index:1,element:'Se',start_cart_A:[9.9,0,0],end_cart_A:[.1,.2,.3],end_unwrapped_cart_A:[10.1,.2,.3],
      displacement_cart_A:[.2,.2,.3],displacement_A:length,unit_direction_cart:[.2/length,.2/length,.3/length]},
    {index:2,element:'W',start_cart_A:[5,5,5],end_cart_A:[5,5,5],end_unwrapped_cart_A:[5,5,5],
      displacement_cart_A:[0,0,0],displacement_A:0,unit_direction_cart:[0,0,0]}]};
}
function result(overrides={}){
  return {version:1,available:true,unit:'angstrom',method:'minimum_image_fixed_cell',
    stages:[stage(),stage('ai',false),stage('qe')],trajectory_available:true,
    trend:[{phase:'ai',step:0,rms_displacement_A:0,max_displacement_A:0},
      {phase:'ai',step:7,rms_displacement_A:.1,max_displacement_A:.2},
      {phase:'ai',step:100,rms_displacement_A:.3,max_displacement_A:.4},
      {phase:'qe',step:1,rms_displacement_A:.01,max_displacement_A:.02},
      {phase:'qe',step:3,rms_displacement_A:.02,max_displacement_A:.03}],...overrides};
}
function tableText(h){return h.get('motion-table-body').children.map(row=>row.children.map(cell=>cell.textContent));}

test('module loads after memory and has its own displacement pane',()=>{
  assert(html.indexOf('src="/web/motion.js"')>html.indexOf('src="/web/memory.js"'));
  assert(html.includes('data-pane="p-motion"'));assert(html.includes('id="motion-view"'));
  assert(app.includes('window.perfumerMotionLanguageChanged?.()'));
  assert(app.includes('window.perfumerMotionResize?.()'));
  assert(app.includes('window.perfumerMotionShow?.()'));
});

test('periodic endpoints and arrow scale preserve the actual atomic positions and numbers',()=>{
  const h=harness();h.set(result());const viewer=h.viewers[0];
  assert.equal(viewer.models.length,2);
  assert.equal(viewer.config.backgroundColor,'#ffffff');assert.equal(viewer.config.backgroundAlpha,1);
  assert.equal(viewer.viewStyle.style,'');
  assert(viewer.models[0].source.includes('Se 9.9 0 0'));
  assert(viewer.models[1].source.includes('Se 10.1 0.2 0.3'),'Use backend closest image, not wrapped endpoint.');
  assert.equal(viewer.models[0].style.sphere.opacity,.25);assert.equal(viewer.models[1].style.sphere.opacity,1);
  assert.equal(viewer.arrows.length,1,'A stationary atom has no directional arrow.');
  assert.deepEqual(viewer.arrows[0].start,{x:9.9,y:0,z:0});
  assert.deepEqual(viewer.arrows[0].end,{x:10.1,y:.2,z:.3});
  assert.equal(viewer.arrows[0].mid,.75,'Arrow head uses a length fraction, not a fixed offset.');
  const before=tableText(h),models=viewer.models.map(model=>model.source),summary=h.get('motion-summary').children.map(item=>item.textContent);
  assert.equal(before[0][1],'0.200000');assert.equal(before[1][5],'—');
  h.change('motion-scale',100);
  assert.deepEqual(viewer.arrows[0].end,{x:29.9,y:20,z:30});
  assert.deepEqual(viewer.models.map(model=>model.source),models);assert.deepEqual(tableText(h),before);
  assert.deepEqual(h.get('motion-summary').children.map(item=>item.textContent),summary);
  assert(h.get('motion-scale-note').textContent.includes('仅箭头长度放大 100×'));
  h.change('motion-scale',999);assert.deepEqual(viewer.arrows[0].end,{x:10.1,y:.2,z:.3});
  assert.deepEqual(h.warnings,[]);
});

test('atom selection and hover label one-based indices at the real endpoint',()=>{
  const h=harness();h.set(result());const viewer=h.viewers[0];
  h.change('motion-atom',1);
  assert.deepEqual(viewer.labels,[{label:'Se #1',spec:{position:{x:10.1,y:.2,z:.3},backgroundColor:'#ffffff',backgroundOpacity:.96,fontColor:'#39424c',borderColor:'#d7dce1',borderThickness:1,fontSize:16,inFront:true}}]);
  assert(h.get('motion-table-body').children[0].classList.contains('motion-selected'));
  viewer.models[0].hover(viewer.models[0].atoms[1]);
  assert.equal(viewer.labels[0].label,'W #2');assert.equal(h.get('motion-atom').value,'2');
  h.get('motion-table-body').children[0].onclick();assert.equal(viewer.labels[0].label,'Se #1');
  h.change('motion-atom','');assert.equal(viewer.labels.length,0);
});

test('initial and reset views show an oblique angle without disturbing user rotation on scale or selection',()=>{
  const h=harness();h.set(result());const viewer=h.viewers[0],initial=viewer.getView();
  assert.deepEqual(viewer.rotations,[[55,'x'],[25,'y']]);
  const userView=[2,3,4,15,.1,.2,.3,.9];viewer.setView(userView);
  h.change('motion-scale',20);h.change('motion-atom',1);h.window.perfumerMotionResize();
  assert.deepEqual(viewer.getView(),userView);assert.equal(viewer.rotations.length,2);
  h.get('motion-reset').onclick();assert.deepEqual(viewer.getView(),initial);
  h.change('motion-stage','ai');
  assert.deepEqual(viewer.rotations,[[55,'x'],[25,'y'],[55,'x'],[25,'y']]);
  assert.deepEqual(viewer.getView().slice(4),initial.slice(4),'Stage switches use the same absolute orientation.');
});

test('tiny nonzero displacements retain signed scientific notation while exact zero stays zero',()=>{
  const h=harness(),tiny=stage('qe');
  tiny.summary={max_displacement_A:1.36855e-7,mean_displacement_A:6.84275e-8,rms_displacement_A:9.67711e-8,max_atom_index:1};
  Object.assign(tiny.atoms[0],{displacement_A:1.36855e-7,displacement_cart_A:[-1.36855e-7,0,0],
    unit_direction_cart:[-1,0,0],end_unwrapped_cart_A:[9.9-1.36855e-7,0,0]});
  h.set(result({stages:[tiny],trajectory_available:false,trend:[]}));
  const table=tableText(h),summary=h.get('motion-summary').children.map(item=>item.textContent);
  assert.equal(table[0][1],'-1.36855e-7');assert.equal(table[0][2],'0');assert.equal(table[0][4],'1.36855e-7');
  assert.equal(table[1][4],'0');assert(summary.some(item=>item.includes('1.36855e-7 Å')));
  assert(h.get('motion-table-note').textContent.includes('打印精度'));
});

test('phase trends use actual recorded indices, separate origins, and verified QE labels',()=>{
  const h=harness();h.set(result());let chart=h.charts.at(-1);
  assert.equal(chart.option.grid.length,2);assert.equal(chart.option.series.length,4);
  assert.deepEqual(plain(chart.option.series[0].data),[[0,0],[7,.1],[100,.3]]);
  assert.deepEqual(plain(chart.option.series[2].data),[[1,.01],[3,.02]]);
  assert(chart.option.series.every(series=>series.smooth===false&&series.showSymbol));
  assert(h.get('motion-status').textContent.includes('本次弛豫起点'));
  assert(h.get('motion-status').textContent.includes('末态已通过 QE 收敛验证'));
  h.change('motion-stage','ai');chart=h.charts.at(-1);
  assert.equal(chart.option.grid.length,1);assert.equal(chart.option.series.length,2);
  assert(h.get('motion-status').textContent.includes('候选末态（未经 QE 收敛验证）'));
  assert(!h.get('motion-status').textContent.includes('AI 未收敛'));
  h.change('motion-stage','qe');chart=h.charts.at(-1);
  assert.deepEqual(plain(chart.option.series[0].data),[[1,.01],[3,.02]]);
  assert.equal(chart.option.xAxis[0].name,'QE 能量评估序号');
});

test('two-phase plots reserve separate short legends and readable text without invading plots',()=>{
  for(const language of ['zh','en']){
    const h=harness({language});h.get('motion-chart').clientWidth=436;h.set(result());
    const {option}=h.charts.at(-1);
    assert.equal(h.get('motion-chart').style.height,'720px');
    assert.equal(option.textStyle.fontSize,15);
    assert.equal(option.title.length,2);assert.equal(option.legend.length,2);
    for(let index=0;index<2;index++){
      const title=option.title[index],legend=option.legend[index],grid=option.grid[index];
      assert.equal(title.textStyle.fontSize,16);assert.equal(legend.textStyle.fontSize,15);
      assert.equal(legend.data.length,2);
      assert.deepEqual(Array.from(legend.data,name=>legend.formatter(name)),language==='zh'?['均方根','最大']:['RMS','Maximum']);
      assert(legend.data.every(name=>option.series.some(series=>series.name===name&&series.xAxisIndex===index)));
      assert(title.top+24<=legend.top,'Title has its own row.');
      assert(legend.top+28<grid.top,'Legend cannot wrap into the plotting rectangle.');
      assert(grid.top+grid.height+50<(option.title[index+1]?.top??720),'Axis labels fit before the next title or chart end.');
      assert.equal(option.xAxis[index].axisLabel.fontSize,15);assert.equal(option.yAxis[index].axisLabel.fontSize,15);
      assert.equal(option.yAxis[index].nameLocation,'middle','Units use a separate vertical axis title, away from the legend.');
    }
  }
});

test('tiny displacement ticks stay compact while tooltips keep values and evaluation indices separate',()=>{
  const h=harness({language:'en'}),tiny=1.36855123e-7;
  h.set(result({stages:[stage('qe')],trend:[{phase:'qe',step:1,rms_displacement_A:tiny,max_displacement_A:tiny*2}]}));
  const {option}=h.charts.at(-1),axis=option.yAxis[0];
  assert.equal(h.get('motion-chart').style.height,'360px');
  assert.equal(axis.axisLabel.formatter(0),'0');
  assert.equal(axis.axisLabel.formatter(0.00000015),'1.5e-7');
  assert.equal(axis.axisLabel.formatter(.09),'0.09');
  assert.equal(option.series[0].data[0][1],tiny,'Tick formatting must not round stored values.');
  const tooltip=option.tooltip.formatter(option.series.map(series=>({seriesName:series.name,value:series.data[0]})));
  assert.equal(tooltip,'Quantum ESPRESSO · Evaluation 1<br>RMS: 1.36855e-7 Å<br>Maximum: 2.73710e-7 Å');
  assert.equal(option.tooltip.confine,true);assert.equal(option.tooltip.textStyle.fontSize,15);
  assert(!tooltip.includes('1 Å'),'Evaluation indices must not acquire displacement units.');
  assert.equal(option.tooltip.formatter([{seriesName:option.series[0].name,value:[1,NaN]}]),'');
});

test('UTF-8 scientific symbols and Chinese text survive rendering without conversion',()=>{
  const bytes=fs.readFileSync(new URL('../web/motion.js',import.meta.url));
  assert.equal(new TextDecoder('utf-8',{fatal:true}).decode(bytes),module);
  assert(!module.includes('\ufffd'));
  const h=harness();h.set(result());
  assert.equal(h.get('motion-tab-title').textContent,'原子位移');
  assert.equal(h.get('motion-table-head').children[0].children[1].textContent,'Δx (Å)');
  assert(h.get('motion-description').textContent.includes('最邻近周期位移'));
  assert(h.get('motion-view-note').textContent.includes('半透明：初态；实心：末态'));
  assert(h.get('motion-table-note').textContent.includes('零位移无方向'));
});

test('endpoint-only, historical, incompatible, and malformed results never fabricate a path',()=>{
  const h=harness();h.set(result({trajectory_available:false,trend:[]}));
  assert.equal(h.charts.length,0);assert.equal(h.get('motion-chart').hidden,true);
  assert(h.get('motion-trend-note').textContent.includes('未插值'));
  h.set(null);assert.equal(h.get('motion-content').hidden,true);assert(h.get('motion-empty').textContent.includes('保存的初末态结构补算'));
  assert.equal(h.viewers[0].arrows.length,0);assert.equal(h.viewers[0].models.length,0);
  h.set({version:1,available:false,reason:'cell_changed'});assert(h.get('motion-empty').textContent.includes('晶胞发生变化'));
  const invalid=result();invalid.stages.forEach(value=>value.atoms[0].end_unwrapped_cart_A=[NaN,0,0]);
  h.set(invalid);assert.equal(h.get('motion-content').hidden,true);assert.equal(h.viewers[0].arrows.length,0);
  h.window.perfumerMotionClear();assert(h.get('motion-empty').textContent.includes('完成结构弛豫后'));
});

test('English text, deferred nonzero-size rendering, and late script initialization work',()=>{
  const h=harness({language:'en',visible:false,initial:result()});
  assert.equal(h.viewers.length,0);assert.equal(h.charts.length,0);
  assert.equal(h.get('motion-tab-title').textContent,'Atomic displacement');
  assert(h.get('motion-description').textContent.includes('not a molecular dynamics trajectory'));
  h.show();assert.equal(h.viewers.length,1);assert.equal(h.charts.length,1);assert(h.viewers[0].resizes>0);assert(h.charts[0].resizes>0);
  h.change('motion-stage','ai');assert(h.get('motion-status').textContent.includes('Candidate endpoint (not verified by QE)'));
  h.run("uiLanguage='zh'");h.window.perfumerMotionLanguageChanged();assert.equal(h.get('motion-tab-title').textContent,'原子位移');
  h.window.perfumerMotionResize();assert(h.charts.at(-1).resizes>0);
});

test('a selected tab inside a closed artifact panel waits for real dimensions before creating canvases',()=>{
  const h=harness();h.get('motion-view').clientWidth=0;h.set(result());
  assert.equal(h.viewers.length,0);assert.equal(h.charts.length,0);
  h.window.perfumerMotionShow();assert.equal(h.viewers.length,0);assert.equal(h.charts.length,0);
  h.get('motion-view').clientWidth=340;h.window.perfumerMotionResize();
  assert.equal(h.viewers.length,1);assert.equal(h.charts.length,1);
});

test('actual tool wiring isolates motion by selected result and restores earlier motion on selection',()=>{
  const h=harness(),structure={formula:'Si',lattice:[[4,0,0],[0,4,0],[0,0,4]],sites:[{element:'Si',frac:[0,0,0]}]};
  h.tool({name:'relax_structure',result:{atomic_motion:result(),trajectory:[]}});
  assert(h.run('lastMotion.available'));assert.equal(h.get('motion-content').hidden,false);
  const earlier=h.run('selectedResult.id');
  h.tool({name:'predict_band_structure',result:{eigenvalues_ev:[[[0]]],input_structure:structure}});
  assert.equal(h.run('selectedResult.id'),earlier,'A background result does not steal the active relaxation.');h.run('selectResult(resultStore.records.at(-1).id)');
  assert.equal(h.run('lastMotion'),undefined);assert.equal(h.get('motion-content').hidden,true);
  h.context.earlier=earlier;h.run('selectResult(earlier)');assert(h.run('lastMotion.available'));assert.equal(h.get('motion-content').hidden,false);
  h.tool({name:'inspect_structure',result:{structure}});
  h.run('selectResult(resultStore.records.at(-1).id)');
  assert.equal(h.run('lastMotion'),undefined);assert.equal(h.get('motion-content').hidden,true);
  h.tool({name:'relax_structure',result:{atomic_motion:result(),trajectory:[]}});
  h.tool({name:'prepare_structure',result:{structure}});
  h.run('selectResult(resultStore.records.at(-1).id)');
  assert.equal(h.get('motion-content').hidden,true);
  h.tool({name:'relax_structure',result:{atomic_motion:result(),trajectory:[]}});
  h.tool({name:'relax_structure',result:{trajectory:[],relaxed_structure:structure}});
  h.run('selectResult(resultStore.records.at(-1).id)');
  assert.equal(h.run('lastMotion'),null);assert(h.get('motion-empty').textContent.includes('历史结果'));
  h.tool({name:'relax_structure',result:{atomic_motion:result(),trajectory:[]}});
  h.run('selectResult(resultStore.records.at(-1).id)');
  const valid=h.run('selectedResult.id');
  h.tool({name:'relax_structure',isError:true,result:{error:'failed'}});
  assert.equal(h.run('selectedResult.id'),valid,'An empty failed call must not replace the explicitly selected valid result.');
  assert.equal(h.get('motion-content').hidden,false,'The selected valid result keeps its own motion data.');
  h.tool({name:'relax_structure',result:{atomic_motion:result(),trajectory:[]}});h.run('clearArtifacts()');
  assert.equal(h.run('lastMotion'),undefined);assert.equal(h.get('motion-content').hidden,true);
});
