/** Presentation preferences, real UI modules and real inline event handlers; no services. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const app=[...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].find(item=>! /\bsrc\s*=/.test(item[1])&&/^\s*const \$=/.test(item[2]))[2];
const boot=app.indexOf('/* ---------- boot:');
const modules=['ui-language','band-display','relax-display','memory','motion'].map(name=>fs.readFileSync(new URL(`../web/${name}.js`,import.meta.url),'utf8'));
for(const code of [app,...modules])new vm.Script(code);

function harness({language='en'}={}){
  const nodes=new Map(),all=[],requests=[],charts=[],staticLabels=[],handlers={};
  function node(tag='div'){
    const children=[],queries=new Map(),classes=new Set(),attrs={},listeners={};let text='',markup='';
    const n={tagName:tag.toUpperCase(),children,dataset:{},style:{setProperty(key,value){this[key]=value;}},value:'',checked:false,disabled:false,hidden:false,open:false,
      getContext:()=>({measureText:text=>({width:String(text).length*10})}),scrollTop:0,scrollHeight:1000,clientHeight:360,clientWidth:640,options:[],
      classList:{add:(...keys)=>keys.forEach(key=>classes.add(key)),remove:(...keys)=>keys.forEach(key=>classes.delete(key)),contains:key=>classes.has(key),toggle(key,on){if(on??!classes.has(key))classes.add(key);else classes.delete(key);}},
      setAttribute(key,value){attrs[key]=value;},getAttribute:key=>attrs[key],
      appendChild(child){children.push(child);return child;},append(...items){children.push(...items);},replaceChildren(...items){children.splice(0,children.length,...items);text='';markup='';},
      querySelector(key){if(!queries.has(key))queries.set(key,node());return queries.get(key);},
      querySelectorAll(selector){const found=[];const walk=item=>{for(const child of item.children){if(selector==='[data-progress]'&&child.dataset.progress!==undefined)found.push(child);walk(child);}for(const child of item._queries?.values()||[])walk(child);};walk(this);return found;},
      add(option){this.options.push(option);children.push(option);},addEventListener(name,callback){listeners[name]=callback;},fire(name,event){return listeners[name]?.(event);},
      click(){if(!this.disabled)return this.onclick?.({stopPropagation(){}});},remove(){},_queries:queries,
    };
    Object.defineProperties(n,{textContent:{get:()=>text,set:value=>{text=String(value);children.length=0;}},innerHTML:{get:()=>markup,set:value=>{markup=String(value);children.length=0;queries.clear();}}});all.push(n);return n;
  }
  const $=selector=>{if(!nodes.has(selector))nodes.set(selector,node());return nodes.get(selector);};
  for(const match of html.matchAll(/data-ui="([^"]+)"/g)){const n=node();n.setAttribute('data-ui',match[1]);staticLabels.push(n);}
  const selectAll=selector=>selector==='[data-ui]'?staticLabels:selector==='[data-token-option]'?all.filter(n=>n.dataset.tokenOption!==undefined):selector==='.msg.tool'?all.filter(n=>n.className==='msg tool'):selector==='#chatlist .srow'?$('#chatlist').children.filter(n=>n.className?.split(' ').includes('srow')):[];
  const config={builtin:false,model:'local',base_url:'http://local/v1',ui_language:language,band_smoothing:true,
    context_length:16384,max_output_tokens:2048,auto_compact:true,memory_enabled:true,ai_steps:100,ai_step_mode:'fixed'};
  const json=value=>({ok:true,json:async()=>structuredClone(value)});
  const document={querySelector:$,querySelectorAll:selectAll,getElementById:id=>$('#'+id),createElement:node,body:node('body'),documentElement:node('html'),
    readyState:'complete',addEventListener:(name,fn)=>{handlers[name]=fn;}};
  const echarts={init(host){const chart={host,setOption(option){this.option={...this.option,...option,grid:{...this.option?.grid,...option.grid}};},dispose(){},resize(){}};charts.push(chart);return chart;}};
  const context=vm.createContext({document,navigator:{language:'zh-CN'},window:{addEventListener(){},echarts},echarts,
    getComputedStyle:()=>({fontWeight:'600',fontSize:'18px',fontFamily:'sans-serif'}),ResizeObserver:class{observe(){}},Option:class{constructor(text,value){
      const option=node('option');option.textContent=text;option.value=String(value);
      Object.defineProperty(option,'text',{get:()=>option.textContent,set:value=>{option.textContent=value;}});return option;
    }},
    marked:{setOptions(){},parse:text=>text},DOMPurify:{sanitize:text=>text},console,
    localStorage:{getItem(){return null;},setItem(){},removeItem(){}},setTimeout:fn=>{queueMicrotask(fn);return 1;},clearTimeout(){},setInterval(){return 1;},clearInterval(){},TextDecoder,
    fetch:async(url,options)=>{requests.push({url,options});if(url==='/api/config'){if(options?.method==='POST')Object.assign(config,JSON.parse(options.body));return json(config);}
      if(url.includes('/memory'))return json({memory:{notes:'用户原始备注',enabled:true,files:[]},preview:url.includes('ui_language=zh')?'中文预览':'English preview'});return json([]);},
  });
  vm.runInContext(fs.readFileSync(new URL('../web/result-store.js',import.meta.url),'utf8'),context);context.PerfumerResultStore=context.window.PerfumerResultStore;
  vm.runInContext(app.slice(0,boot),context);
  // Tests without boot isolate an explicitly selected UI locale, independent of the reply locale.
  context.fixtureLanguage=language;vm.runInContext('uiLanguage=fixtureLanguage',context);
  modules.forEach(code=>vm.runInContext(code,context));
  return {$,context,config,requests,charts,staticLabels,handlers,document,run:code=>vm.runInContext(code,context),node,
    event(event){context.event=event;vm.runInContext('handleEvent(event)',context);},boot:()=>vm.runInContext(app.slice(boot),context)};
}

test('saved UI language stays independent of old Chinese conversation and model events',async()=>{
  const h=harness();h.event({type:'language',language:'zh'});await h.run('loadConfig()');assert.equal(h.run('uiLanguage'),'en');assert.equal(h.run('replyLanguage'),'zh');
  assert(h.staticLabels.every(n=>!/[\u4e00-\u9fff]/.test(n.textContent)));
  h.event({type:'language',language:'zh'});h.event({type:'tool_call',name:'relax_structure',arguments:'{}'});
  h.event({type:'status',text:'MACE/FIRE：已完成 10/100 步（固定步数），最大力 0.02 eV/Å。'});
  const row=h.$('#msgs').children.at(-1);
  assert(row.querySelector('.tsum').textContent.includes('10/100 steps'));
  h.event({type:'tool_result',name:'relax_structure',summary:'中文历史摘要',result:{phases:[{steps:100}],qe:{converged:true},converged:true,fmax_final_ev_per_A:.02}});
  assert(!/[\u4e00-\u9fff]/.test(row.querySelector('.tsum').textContent));
  assert(row.querySelector('.tsum').textContent.includes('Perfumer-relax model'));
  h.run("uiLanguage='zh';refreshUILanguage()");assert(row.querySelector('.tsum').textContent.includes('已收敛'));
  const legacy=h.context.window.PerfumerUI.toolSummary({name:'relax_structure',result:{phases:[{steps:100}],converged:true,fmax_final_ev_per_A:.02}});
  assert(legacy.includes('尚未通过收敛验证'),'A legacy model-only result must not acquire QE verification.');
  assert.equal(h.run('replyLanguage'),'zh');
  h.event({type:'language',language:'en'});assert.equal(h.run('uiLanguage'),'zh');
  const metals=h.context.window.PerfumerUI.toolSummary({name:'predict_band_structure',result:{convention:'fermi',analysis:{n_bands_crossing_fermi:3}}});
  assert(metals.includes('能带预测已完成'),'Historical output without original samples or current metrics keeps a concise completion summary.');
  assert(!metals.includes('金属'),'A historical field must not imply independently established metallicity.');
});

test('only real tool progress is collapsed and coalesced with a truthful final summary',()=>{
  const h=harness();h.event({type:'status',text:'Requesting the local language model…'});
  assert.equal(h.$('#msgs').children.length,0,'A runtime notice must not create a fake Actions tool');
  h.event({type:'tool_call',name:'relax_structure',arguments:'{"steps":100}'});
  assert.equal(h.$('#msgs').children.length,1);assert(h.$('#msgs').children[0].innerHTML.includes('<details class="tool-log">'));
  const row=h.$('#msgs').children.at(-1);for(let n=1;n<=100;n++)h.event({type:'status',text:`Perfumer relax model: ${n}/100 steps (fixed), max force .02 eV/A.`});
  assert.equal(row.querySelector('.log-lines').children.length,1);
  assert(!/<details[^>]*\bopen\b/.test(row.innerHTML));assert(row.querySelector('.tsum').textContent.includes('100/100 steps'));
  h.event({type:'tool_result',name:'relax_structure',isError:true,result:{error:'failed'}});
  assert(row.querySelector('.tsum').textContent.startsWith('Failed'));assert.equal(row.querySelector('.stepline').querySelector('.tick').textContent,'×');
  h.event({type:'status',text:'Waiting for the final answer…'});assert.equal(h.$('#msgs').children.length,1);
  assert(row.querySelector('.tsum').textContent.startsWith('Failed'),'An unassociated notice must not overwrite a completed tool outcome');
});

test('branding changes assistant prose only, preserving code, links, filenames and input strings',()=>{
  const h=harness(),api=h.context.window.PerfumerUI;
  const values=[['MACE/FIRE and ML pointwise model',false],['MACE and pointwise model',true],['/models/MACE.json',false],['MACE',true],['Quantum ESPRESSO',false]];
  const nodes=values.map(([nodeValue,protectedNode])=>({nodeValue,parentElement:{closest:()=>protectedNode?{}:null}}));
  h.document.createTreeWalker=()=>{let index=0;return {nextNode:()=>nodes[index++]||null};};
  api.brandAssistant({});assert.equal(nodes[0].nodeValue,'Perfumer-relax model and Perfumer-band model');
  assert.equal(nodes[1].nodeValue,values[1][0]);assert.equal(nodes[2].nodeValue,values[2][0]);assert.equal(nodes[3].nodeValue,'MACE');assert.equal(nodes[4].nodeValue,'Quantum ESPRESSO');
  assert.equal(api.brandText('使用 ML 逐点模型 预测能带'),'使用 Perfumer-band model 预测能带');
  assert.equal(api.brandText('ML pointwise-model bands'),'Perfumer-band model bands');
  assert.equal(api.brandText('/models/ML 逐点模型.json'),'/models/ML 逐点模型.json');
  assert.equal(api.brandText('pooled_point_lr1e4_final'),'Perfumer-band model');
  assert.equal(api.brandText('/models/pooled_point_lr1e4_final.pth'),'/models/pooled_point_lr1e4_final.pth');
  assert.equal(api.brandText('Perfumer-band model v1.1'),'Perfumer-band model');
  assert.equal(api.brandText('Perfumer relax model'),'Perfumer-relax model');
  assert.equal(api.brandText('Perfumer relax model v1.2'),'Perfumer-relax model');
});

test('public model names are uniform and raw versions remain available in provenance',()=>{
  const h=harness(),api=h.context.window.PerfumerUI;
  for(const language of ['en','zh']){
    h.run(`uiLanguage='${language}'`);
    for(const source of [{model_version:'Perfumer-band model v1.1'},{model_provenance:{model_version:'Perfumer-band model v1.1'}},{provenance:{model_version:'Perfumer-band model v1.1'}}]){
      const summary=api.toolSummary({name:'predict_band_structure',result:{...source,analysis:{band_gap_ev:1.25}}});
      assert(summary.startsWith('Perfumer-band model'));assert(!summary.includes('v1.0'));
      h.context.versioned=source;assert.equal(h.run('resultModelLabel(versioned)'),'Perfumer-band model');
      h.run('renderBandProvenance(versioned)');
      assert(h.$('#bandProvenanceData').children.some(node=>node.textContent==='Perfumer-band model v1.1'));
      assert.equal(source.model_version||source.model_provenance?.model_version||source.provenance?.model_version,'Perfumer-band model v1.1');
    }
    assert(api.toolSummary({name:'predict_band_structure',result:{model_version:'pooled_point_lr1e4_final',analysis:{}}}).startsWith('Perfumer-band model'));
    assert(api.toolSummary({name:'relax_structure',result:{model:{model_version:'Perfumer relax model v1.2'},phases:[{steps:2}]}}).startsWith('Perfumer-relax model'));
  }
});

test('language preview refreshes session actions and local model status without touching titles',async()=>{
  const h=harness();Object.assign(h.config,{builtin:true,builtin_available:true,builtin_label:'Qwen3.8-27B Q4_K_M (local)'});
  await h.run('loadConfig()');
  const title='A complete user title / 用户自己的完整标题';
  const row=h.node();row.className='srow';row.sessionMetadata={id:'existing',title,turns:1,updated:Date.now()-3*86400000};row.archived=false;
  row.querySelector('.stt').textContent=title;row.querySelector('.stt').title=title;h.$('#chatlist').appendChild(row);
  h.$('#cf_ui_language').value='zh';h.$('#cf_ui_language').onchange();
  assert.equal(row.querySelector('.smore').title,'会话操作');
  assert.equal(row.querySelector('.smore').getAttribute('aria-label'),'会话操作：'+title);
  assert.equal(row.querySelector('.st').getAttribute('aria-label'),'打开会话：'+title);
  assert.equal(h.$('#cfBtMeta').textContent,'Qwen3.8-27B Q4_K_M（本地） · 在线');assert.equal(h.$('#llmStatTxt').textContent,'Qwen3.8-27B Q4_K_M（本地）');
  assert.equal(row.querySelector('.stt').textContent,title);assert.equal(row.querySelector('.stt').title,title);
  h.$('#cf_ui_language').value='en';h.$('#cf_ui_language').onchange();
  assert.equal(row.querySelector('.smore').title,'Conversation actions');
  assert.equal(row.querySelector('.smore').getAttribute('aria-label'),'Conversation actions: '+title);
  assert.equal(row.querySelector('.st').getAttribute('aria-label'),'Open conversation: '+title);
  assert.equal(h.$('#cfBtMeta').textContent,'Qwen3.8-27B Q4_K_M (local) · online');
  assert.equal(row.querySelector('.stt').textContent,title);
});

test('smooth connections render interpolated curves through exact raw knots and persist the preference',async()=>{
  const h=harness();const res={eigenvalues_ev:[Array.from({length:9},(_,i)=>[Math.sin(i)*.6123456789,i*.2123456789+3])],kpath_x:Array.from({length:9},(_,i)=>i),highsym_labels:{G:[0],X:[8]},segment_breaks:[5],geometry_source:'QE-relaxed',analysis:{band_gap_ev:.77}};
  const original=JSON.stringify(res);h.context.res=res;h.run('lastBand=res;drawBand(res)');assert.equal(h.$('#bandSmoothing').checked,true);
  const chart=h.charts.at(-1).option;
  for(let b=0;b<2;b++){
    const series=chart.series[b];assert(series.data.length>res.kpath_x.length);assert.equal(series.smooth,false);assert.equal(series.connectNulls,false);
    const knots=series.data.filter(p=>p[2]>=0);assert.equal(knots.length,res.kpath_x.length);
    for(const [x,y,k] of knots){assert.equal(x,res.kpath_x[k]);assert.equal(y,res.eigenvalues_ev[0][k][b]);}
    assert(series.data.some(p=>p[0]===5&&p[1]===null));
  }
  const point=data=>({data,marker:'',seriesName:'Band 0'});
  assert(chart.tooltip.formatter([point(chart.series[0].data.find(p=>p[2]>=0))]).includes('Original prediction point'));
  assert(chart.tooltip.formatter([point(chart.series[0].data.find(p=>p[2]===-1&&p[1]!==null))]).includes('Curve interpolation (display only)'));
  assert.equal(h.$('#band-display-note').textContent,'');
  assert.match(h.$('#bandProvenanceData').children.map(node=>node.textContent).join(' '),/Model reference zero/);
  h.$('#bandSmoothing').checked=false;await h.$('#bandSmoothing').onchange();assert.equal(h.config.band_smoothing,false);assert.equal(JSON.stringify(res),original);
  assert.equal(h.$('#band-display-note').textContent,'');
  assert.match(h.$('#bandProvenanceData').children.map(node=>node.textContent).join(' '),/Model reference zero/);
  const straight=h.charts.at(-1).option.series[0].data.filter(p=>p[1]!==null);assert.equal(straight.length,res.kpath_x.length);
  for(const [x,y,k] of straight){assert.equal(x,res.kpath_x[k]);assert.equal(y,res.eigenvalues_ev[0][k][0]);}
  h.run('drawBand({eigenvalues_ev:[],kpath_x:[]})');assert(h.$('#bandchart').textContent.includes('cannot be plotted'));
  const nCharts=h.charts.length;h.run('drawBand({eigenvalues_ev:[[[1],[2]]],kpath_x:[0,Infinity]})');
  assert.equal(h.charts.length,nCharts);assert(h.$('#bandchart').textContent.includes('cannot be plotted'));
});

test('disconnected paths retain the full axis range when a later segment resets its distance',()=>{
  const h=harness();h.run('drawBand({eigenvalues_ev:[[[1],[2],[3],[4]]],kpath_x:[0,8,1,3]})');
  const chart=h.charts.at(-1).option;assert.equal(chart.xAxis.max,8);assert(chart.series[0].data.some(p=>p[0]===1&&p[1]===null));
});

test('v2 chart labels follow each spin rank window and preserve model release provenance',()=>{
  const h=harness();h.context.res={eigenvalues_ev:[[[0,1],[1,2]],[[2,3],[3,4]]],kpath_x:[0,1],
    requested_band_indices:[[11,12],[21,22]],model_version:'Perfumer-band model',model_provenance:{model_release_version:'2.0.0'}};
  h.run('drawBand(res)');assert.equal(h.charts.at(-1).option.series[0].name,'Band 11');
  h.run('bandView.spin=1;drawBand(res)');assert.equal(h.charts.at(-1).option.series[0].name,'Band 21');
  assert(h.$('#bandProvenanceData').children.some(node=>node.textContent==='2.0.0'));
  const chart=h.charts.at(-1).option;
  const tooltip=chart.tooltip.formatter([{data:[0,2,0],marker:'',seriesName:'<img src=x onerror=bad>'}]);
  assert(!tooltip.includes('<img'));assert(tooltip.includes('&lt;img'));
});

test('v2 summaries report model band separation directly while retaining scientific details',()=>{
  const h=harness(),row=Array.from({length:12},(_,i)=>i-6);
  h.context.res={convention:'vb',energy_reference:'shared_vbm_zero',band_axis_semantics:'fixed_global_energy_rank',
    spectral_contract:{selection_rule:'fixed_global_energy_rank'},eigenvalues_ev:[[row,row],[row,row]],kpath_x:[0,1],
    requested_band_indices:[Array.from({length:12},(_,i)=>i+11),Array.from({length:12},(_,i)=>i+21)],model_version:'Perfumer-band model'};
  for(const language of ['en','zh']){
    h.run(`uiLanguage='${language}';drawBand(res)`);
    const note=h.$('#band-spin-note').textContent;
    assert.match(note,language==='en'?/Model band separation in this channel: 1 eV/:/本通道模型能带间隔：1 eV/);
    assert.doesNotMatch(note,/unverified|not independently|未经.*验证|非.*DFT|no.*SOC/i);
    const summary=h.context.window.PerfumerUI.toolSummary({name:'predict_band_structure',result:h.context.res});
    assert.match(summary,language==='en'?/^Perfumer-band model: Model band separation: 1 eV\.$/:/^Perfumer-band model：模型能带间隔 1 eV。$/);
    assert.doesNotMatch(summary,/Predicted band gap|预测带隙/);
    const provenance=h.$('#bandProvenanceData').children.map(node=>node.textContent).join(' ');
    assert.match(provenance,language==='en'?/not a physical band gap/:/不等同于物理带隙/);
  }
});

test('ordinary candidate summaries are direct and real failures remain visible',()=>{
  const h=harness(),api=h.context.window.PerfumerUI;
  for(const language of ['en','zh']){
    h.run(`uiLanguage='${language}'`);
    const summary=api.toolSummary({name:'generate_material_candidates',result:{candidate_count:3}});
    assert.match(summary,/3/);assert.doesNotMatch(summary,/unverified|stability|synthesis|未验证|稳定性|可合成/);
    assert.match(api.toolSummary({name:'predict_band_structure',isError:true,result:{error:'unsupported input'}}),language==='en'?/Failed/:/执行失败/);
    assert.match(api.toolSummary({name:'relax_structure',result:{qe:{converged:false},converged:false,phases:[{steps:100}]}}),language==='en'?/convergence unverified/:/尚未通过收敛验证/);
  }
});

test('automatic band selection renders its evidence without upgrading an estimate to a verified gap',()=>{
  const h=harness(),row=Array.from({length:12},(_,i)=>i-4);
  const res={convention:'fermi',energy_reference:'fermi_zero',band_axis_semantics:'fixed_global_energy_rank',
    eigenvalues_ev:[[row,row]],kpath_x:[0,1],requested_band_indices:[Array.from({length:12},(_,i)=>i+1)],
    model_version:'Perfumer-band model',band_request_resolution:{mode:'automatic',policy_version:'fixture-policy-v1',
      estimated:true,reference_verified:false,electron_count:{value:8,source:'fixture assumption',verified:false},
      assumptions:['Synthetic selection evidence'],clipped_low_rank_window:true},
    analysis:{band_gap_ev:null,is_metallic_by_prediction:null,eligible_for_gap_target:false}};
  const before=JSON.stringify(res);h.context.res=res;
  for(const language of ['en','zh']){
    h.run(`uiLanguage='${language}';drawBand(res)`);
    const details=h.$('#bandProvenanceData').children.map(node=>node.textContent).join(' ');
    assert.match(details,language==='en'?/Selected automatically.*does not establish verified occupations/:/程序自动选择.*不代表已验证的电子占据/);
    assert(details.includes('fixture-policy-v1'));assert(details.includes('Synthetic selection evidence'));
    const summary=h.context.window.PerfumerUI.toolSummary({name:'predict_band_structure',result:res});
    assert.doesNotMatch(summary,/Predicted band gap|预测带隙|verified metal|已验证.*金属/i);
    assert.equal(h.charts.at(-1).option.series[0].name,language==='en'?'Band 1':'能带 1');
  }
  assert.equal(JSON.stringify(res),before,'Presentation must preserve the original spectrum and selection evidence.');
  res.band_request_resolution={mode:'automatic',estimated:false,occupation_evidence:'qe_final_xml',reference_verified:false};
  h.run("uiLanguage='en';drawBand(res)");
  const recorded=h.$('#bandProvenanceData').children.map(node=>node.textContent).join(' ');
  assert.match(recorded,/Selected automatically from recorded calculation inputs/);assert.doesNotMatch(recorded,/selection includes estimates/);
  delete res.band_request_resolution;h.run("uiLanguage='en';drawBand(res)");
  assert.doesNotMatch(h.$('#bandProvenanceData').children.map(node=>node.textContent).join(' '),/Selected automatically/,'Old results must not acquire fabricated automatic-selection evidence.');
});

test('post-relaxation provenance separates training model inputs from actual QE counts without changing spectra',()=>{
  const h=harness(),row=Array.from({length:12},(_,i)=>i-6);
  const res={model_version:'Perfumer-band model',geometry_source:'QE-relaxed',convention:'vb',energy_reference:'shared_vbm_zero',
    band_axis_semantics:'fixed_global_energy_rank',requested_band_indices:[Array.from({length:12},(_,i)=>i+4)],
    eigenvalues_ev:[[row,row]],kpath_x:[0,1],model_input:{physical_conditions:{electron_count:18,known_mask:{electron_count:true}}},
    qe_electronic_evidence:{electron_count:26,physical_conditions:{electron_count:26,known_mask:{electron_count:true}}},
    relaxation_lineage:{verified:true,source_structure_fingerprint:'synthetic-source',final_structure_fingerprint:'synthetic-final'},
    band_request_resolution:{mode:'automatic',estimated:false,electron_count:{value:18,source:'training_metadata',verified:true},
      model_basis:{source:'training_metadata',kind:'source_training_basis',inheritance_verified:true},
      basis_comparison:{model_electron_count:18,qe_electron_count:26,electron_count_differs:true,compatible:false,rank_offset_applied:false}}};
  h.context.res=res;const before=JSON.stringify(res);
  for(const language of ['en','zh']){
    h.run(`uiLanguage='${language}';drawBand(res)`);
    const nodes=h.$('#bandProvenanceData').children,details=new Map();
    for(let i=0;i<nodes.length;i+=2)details.set(nodes[i].textContent,nodes[i+1].textContent);
    assert.equal(details.get(language==='en'?'Model request electrons':'模型请求电子数'),'18');
    assert.equal(details.get(language==='en'?'Actual QE electrons':'QE 实际电子数'),'26');
    assert.equal(JSON.parse(details.get(language==='en'?'Model input conditions':'模型输入条件')).electron_count,18);
    assert.equal(JSON.parse(details.get(language==='en'?'Actual QE calculation conditions':'QE 实际计算条件')).electron_count,26);
    assert.equal(JSON.parse(details.get(language==='en'?'Relaxation geometry lineage':'弛豫几何关联')).source_structure_fingerprint,'synthetic-source');
    assert.match(details.get(language==='en'?'Basis handling':'基础处理'),language==='en'?/without shifting model ranks/:/未按电子数差平移/);
    assert.equal(h.charts.at(-1).option.series[0].name,language==='en'?'Band 4':'能带 4');
  }
  assert.equal(JSON.stringify(res),before);
  const legacy=structuredClone(res);delete legacy.band_request_resolution.model_basis;
  delete legacy.qe_electronic_evidence;delete legacy.relaxation_lineage;
  legacy.band_request_resolution.rank_source='qe_final_xml';legacy.band_request_resolution.electron_count={value:26,source:'qe_final_xml',verified:true};
  legacy.band_request_resolution.source_evidence={source:'qe_final_xml',physical_conditions:{electron_count:26}};
  delete legacy.band_request_resolution.qe_evidence;delete legacy.band_request_resolution.basis_comparison;
  h.context.res=legacy;h.run("uiLanguage='en';drawBand(res)");
  assert.match(h.$('#bandProvenanceData').children.map(node=>node.textContent).join(' '),/historical result used the QE count basis without recorded training-basis compatibility/);
  assert.equal(legacy.band_request_resolution.model_basis,undefined,'Historical records must not acquire fabricated lineage.');
});

test('standard target defaults remain explicit estimates and never become actual QE conditions',()=>{
  const h=harness(),row=Array.from({length:12},(_,i)=>i-6);
  const res={model_version:'Perfumer-band model',geometry_source:'unrelaxed input',convention:'vb',
    band_axis_semantics:'fixed_global_energy_rank',requested_band_indices:[Array.from({length:12},(_,i)=>i+7)],
    eigenvalues_ev:[[row,row]],kpath_x:[0,1],model_input:{physical_conditions:{electron_count:24,known_mask:{electron_count:true}}},
    band_request_resolution:{mode:'automatic',estimated:false,electron_count:{value:24,encoded_as_target:true},
      target_protocol:{version:'training-compatible-target-v1',kind:'training_default',source:'fixture standard protocol',estimated:true,
        defaulted_fields:['electron_count'],explicit_fields:[],explicit_unknown_fields:['precision.plane_wave_cutoff_ev'],
        known_mask_meaning:'specified_model_target_not_measurement'}}};
  h.context.res=res;const before=JSON.stringify(res);
  for(const language of ['en','zh']){
    h.run(`uiLanguage='${language}';drawBand(res)`);
    const nodes=h.$('#bandProvenanceData').children,details=new Map();
    for(let i=0;i<nodes.length;i+=2)details.set(nodes[i].textContent,nodes[i+1].textContent);
    assert.match(details.get(language==='en'?'Model target condition source':'模型目标条件来源'),language==='en'?/defaults \(estimated\)/:/默认值（估计）/);
    assert.match(details.get(language==='en'?'Target mask meaning':'目标标记含义'),language==='en'?/specified model target inputs, not measurements/:/已指定的模型目标输入，不代表实测值/);
    assert.equal(details.has(language==='en'?'Actual QE electrons':'QE 实际电子数'),false);
    assert.equal(details.has(language==='en'?'Actual QE calculation conditions':'QE 实际计算条件'),false);
    assert.equal(JSON.parse(details.get(language==='en'?'Model input conditions':'模型输入条件')).known_mask.electron_count,true);
    const summary=h.context.window.PerfumerUI.toolSummary({name:'predict_band_structure',result:res});
    assert.match(summary,language==='en'?/Model band separation/:/模型能带间隔/);
    assert.doesNotMatch(summary,/estimated|not measurements|未经|估计/);
  }
  assert.equal(JSON.stringify(res),before);
  delete res.band_request_resolution.target_protocol;h.run("uiLanguage='en';drawBand(res)");
  assert.doesNotMatch(h.$('#bandProvenanceData').children.map(node=>node.textContent).join(' '),/Standard model defaults/);
});

test('spin headers recompute each raw channel instead of repeating stale historical gaps',()=>{
  const h=harness(),row=[-4,-3,-2,-1,.4,.1,.8,.3,.5,.6,.7,.9];
  const raw=[[row.slice(),row.slice()],[row.map((value,index)=>index<6?value-2:value),row.map((value,index)=>index<6?value-2:value)]];
  const res={convention:'vb',raw_eigenvalues_ev:raw,eigenvalues_ev:structuredClone(raw),kpath_x:[0,1],highsym_labels:{G:[0],X:[1]},analysis_by_spin:[{band_gap_ev:7},{band_gap_ev:8}]};
  const before=JSON.stringify(res);h.context.res=res;h.run('drawBand(res)');
  assert.match(h.$('#band-spin-note').textContent,/Predicted band-group overlap in this channel: 0.1 eV/);
  assert.doesNotMatch(h.$('#band-spin-note').textContent,/7 eV/);
  h.run("uiLanguage='zh';bandView.spin=1;drawBand(res)");
  assert.match(h.$('#band-spin-note').textContent,/本通道预测带隙：1.9 eV/);
  assert.doesNotMatch(h.$('#band-spin-note').textContent,/8 eV/);
  assert.equal(JSON.stringify(res),before);
});

test('legacy filtered results without raw samples are not labelled as original predictions',()=>{
  const h=harness();h.context.res={eigenvalues_ev:[[[0],[2],[1]]],kpath_x:[0,1,2],smoothed:true};h.run('drawBand(res)');
  assert.equal(h.$('#bandSmoothing').disabled,true);assert.equal(h.$('#band-display-note').textContent,'');
  assert(h.$('#bandProvenanceData').children.some(node=>node.textContent.includes('saved smoothed curves')));
  const chart=h.charts.at(-1).option,point={data:chart.series[0].data[0],marker:'',seriesName:'Band 0'};
  assert(chart.tooltip.formatter([point]).includes('Historical saved values'));
});

test('settings persist language and memory preview uses UI language without changing pinned text',async()=>{
  const h=harness();h.config.context_length=49152;await h.run('loadConfig()');
  const option=h.$('#cf_context').options.find(item=>item.value==='49152');
  assert.equal(option.dataset.tokenOption,'49152');assert.equal(option.textContent,'49,152 tokens');
  h.$('#cf_ui_language').value='zh';h.$('#cf_ui_language').onchange();
  assert.equal(option.textContent,'49,152 词元');assert.equal(option.value,'49152','Language preview must preserve the exact context budget.');
  assert.equal(h.run('replyLanguage'),null,'Changing UI language must not create an assistant reply locale.');await h.$('#cfSave').onclick();assert.equal(h.config.ui_language,'zh');
  assert.equal(h.config.context_length,49152);
  h.run("uiLanguage='en';curSession='saved';");await h.$('#btnMemory').click();
  assert.equal(h.$('#memoryTitle').textContent,'Conversation memory and files');assert.equal(h.$('#memoryPreview').textContent,'English preview');assert.equal(h.$('#memoryNotes').value,'用户原始备注');
  assert(h.requests.some(r=>r.url==='/api/sessions/saved/memory?ui_language=en'));
});

test('titles remain complete within a scrollable header and boot waits for presentation scripts',async()=>{
  const h=harness(),title='完整的长标题 '.repeat(80);h.context.title=title;h.run('setChatTitle(title)');assert.equal(h.$('#chatTitle').textContent,title);assert.equal(h.$('#chatTitle').title,title);
  assert(html.includes('max-height:120px;overflow-y:auto'));assert(!app.includes('textContent=t.slice(0,60)'));
  h.document.readyState='loading';const bootPromise=h.boot();assert.equal(h.requests.length,0);assert.equal(typeof h.handlers.DOMContentLoaded,'function');
  h.handlers.DOMContentLoaded();await bootPromise;assert(h.requests.some(r=>r.url==='/api/config'));
});
