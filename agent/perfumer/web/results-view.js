/* Result presentation: readable material names, unit-cell geometry and step tables.
   Display only. Saved scientific records and their identities are never modified. */
(function(root){
  'use strict';
  const ELEMENTS=new Set(('H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe '+
    'Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og').split(' '));
  const SUBSCRIPT={'0':'₀','1':'₁','2':'₂','3':'₃','4':'₄','5':'₅','6':'₆','7':'₇','8':'₈','9':'₉','.':'.'};
  const subscript=value=>String(value).replace(/[0-9.]/g,character=>SUBSCRIPT[character]);
  const gcd=(a,b)=>b?gcd(b,a%b):a;
  // Pauling electronegativities (python/structures.py holds the same table); unknown elements sort last.
  const ELECTRONEGATIVITY=Object.fromEntries('H:2.20 Li:0.98 Be:1.57 B:2.04 C:2.55 N:3.04 O:3.44 F:3.98 Na:0.93 Mg:1.31 Al:1.61 Si:1.90 P:2.19 S:2.58 Cl:3.16 K:0.82 Ca:1.00 Sc:1.36 Ti:1.54 V:1.63 Cr:1.66 Mn:1.55 Fe:1.83 Co:1.88 Ni:1.91 Cu:1.90 Zn:1.65 Ga:1.81 Ge:2.01 As:2.18 Se:2.55 Br:2.96 Kr:3.00 Rb:0.82 Sr:0.95 Y:1.22 Zr:1.33 Nb:1.60 Mo:2.16 Tc:1.90 Ru:2.20 Rh:2.28 Pd:2.20 Ag:1.93 Cd:1.69 In:1.78 Sn:1.96 Sb:2.05 Te:2.10 I:2.66 Xe:2.60 Cs:0.79 Ba:0.89 La:1.10 Ce:1.12 Pr:1.13 Nd:1.14 Pm:1.13 Sm:1.17 Eu:1.20 Gd:1.20 Tb:1.10 Dy:1.22 Ho:1.23 Er:1.24 Tm:1.25 Yb:1.10 Lu:1.27 Hf:1.30 Ta:1.50 W:2.36 Re:1.90 Os:2.20 Ir:2.20 Pt:2.28 Au:2.54 Hg:2.00 Tl:1.62 Pb:2.33 Bi:2.02 Po:2.00 At:2.20 Rn:2.20 Fr:0.70 Ra:0.90 Ac:1.10 Th:1.30 Pa:1.50 U:1.38 Np:1.36 Pu:1.28'.split(' ').map(item=>{const [element,value]=item.split(':');return [element,Number(value)];}));

  /* "Ge1Si1" -> [{element:'Ge',count:1},{element:'Si',count:1}]; null when the text is a name, not a formula. */
  function parseFormula(text){
    const compact=String(text??'').replace(/\s+/g,'');
    if(!compact||!/^(?:[A-Z][a-z]?(?:\d+(?:\.\d+)?)?)+$/.test(compact))return null;
    const parts=[...compact.matchAll(/([A-Z][a-z]?)(\d+(?:\.\d+)?)?/g)].map(match=>({element:match[1],count:match[2]===undefined?1:Number(match[2])}));
    return parts.length&&parts.every(part=>ELEMENTS.has(part.element)&&part.count>0)?parts:null;
  }
  /* Typeset a formula with subscripts. `reduce` divides integer counts by their common factor (Ga4P4 -> GaP). */
  function prettyFormula(text,{reduce=true,order=false}={}){
    let parts=parseFormula(text);if(!parts)return String(text??'');
    // Chemical order: the cation first (AsGa -> GaAs, Se2W -> WSe2). Elements whose electronegativities differ
    // by less than 0.12 keep alphabetical order (GeSi), the same rule as python/structures.py chemical_formula().
    if(order){const merged=new Map();for(const part of parts)merged.set(part.element,(merged.get(part.element)||0)+part.count);
      const negativity=element=>ELECTRONEGATIVITY[element]??5;
      parts=[...merged].map(([element,count])=>({element,count})).sort((a,b)=>a.element.localeCompare(b.element))
        .sort((a,b)=>{const difference=negativity(a.element)-negativity(b.element);return Math.abs(difference)<.12?a.element.localeCompare(b.element):difference;});}
    const whole=parts.every(part=>Number.isInteger(part.count)),factor=reduce&&whole?parts.map(part=>part.count).reduce(gcd):1;
    return parts.map(part=>{const count=whole?part.count/factor:part.count;return part.element+(count===1?'':subscript(count));}).join('');
  }
  const stripExtension=text=>String(text).replace(/\.(?:json|cif|vasp|poscar|xyz|xsf)$/i,'');
  /* The store's identity ("Ga4P4 · InP_COD9008846.cif") in reading form ("GaP · InP_COD9008846"). */
  function displayLabel(identity){
    const seen=[],parts=[];
    for(const segment of String(identity??'').split(' · ')){
      const text=prettyFormula(stripExtension(segment.trim()),{order:true});if(!text)continue;
      const key=text.toLowerCase();if(seen.includes(key))continue;
      seen.push(key);parts.push(text);
    }
    return parts.join(' · ');
  }
  const ACTIONS={predict_band_structure:['能带预测','Band prediction'],relax_structure:['结构弛豫','Structure relaxation'],continue_relax:['继续弛豫','Continued relaxation'],
    inspect_structure:['结构检查','Structure check'],prepare_structure:['单层提取','Monolayer extraction'],build_heterostructure:['异质结堆叠','Heterostructure'],make_supercell:['超胞','Supercell'],generate_material_candidates:['候选结构','Candidate structure'],
    screen_material_candidates:['候选能带比较','Candidate band comparison'],load_material_library_structure:['材料库结构','Library structure'],
    import_materials_project_structure:['Materials Project 导入','Materials Project import'],search_material_library:['材料库检索','Library search']};
  const actionLabel=(tool,ui)=>ACTIONS[tool]?ui(...ACTIONS[tool]):null;
  /* A generated candidate, or a calculation on a candidate's structure file, is named by its formula. */
  const builtMaterial=record=>!!record?.candidateId||/^candidate-\d+$/i.test(String(record?.name||''))||/(?:^|[\\/])candidate-\d+\.json$/i.test(String(record?.source||''));
  function formulaOf(record){
    for(const value of [record?.formula,record?.structure?.formula])if(parseFormula(value))return value;
    const sites=record?.structure?.sites;if(!Array.isArray(sites)||!sites.length)return '';
    const counts=new Map();for(const site of sites)if(ELEMENTS.has(site?.element))counts.set(site.element,(counts.get(site.element)||0)+1);
    return [...counts].map(([element,count])=>element+(count>1?count:'')).join('');
  }
  /* "candidate-03" -> 3, from the candidate's ID or its structure file. */
  function candidateNumber(record){
    const match=/candidate-(\d+)/i.exec([record?.candidateId,record?.name,record?.source].map(value=>String(value||'')).join(' '));
    return match?Number(match[1]):null;
  }
  /* A stack built by build_heterostructure: "MoSe₂/WSe₂ · AB", layers from bottom to top. */
  function stackName(record){
    const stack=record?.structure?.heterostructure||record?.result?.input_structure?.heterostructure;
    if(!stack||typeof stack.label!=='string'||!stack.label)return '';
    return stack.label.split('/').map(part=>prettyFormula(part,{reduce:false})).join('/')+(stack.stacking&&stack.stacking!=='custom'?' · '+stack.stacking:'');
  }
  /* The heading and option name of a record: a stack by its layers, a built candidate by its ordered formula and
     the number of its candidate file ("Ga₂AsP · 候选 03"), anything else by its readable identity. */
  // Names the workers give a structure that has none ("structure", "structure_monolayer", "structure_2x2x2",
  // "relaxed") say nothing about the material; its formula does.
  const GENERATED_NAME=/^(?:structure|relaxed)(?:_monolayer)?(?:_\d+x\d+x\d+)?$/i;
  function materialName(record,identity,ui=(zh,en)=>en){
    const stack=stackName(record);if(stack)return stack;
    if(builtMaterial(record)){const formula=formulaOf(record);
      if(formula){const number=candidateNumber(record);return prettyFormula(formula,{order:true})+(number?' · '+ui('候选','Candidate')+' '+String(number).padStart(2,'0'):'');}}
    const parts=String(identity??'').split(' · ');
    if(GENERATED_NAME.test(parts[0].trim())&&formulaOf(record))parts[0]=formulaOf(record);
    return displayLabel(parts.join(' · '))||String(identity??'');
  }
  /* What tells two band calculations of one material apart, always in this order: spin channels, the geometry
     that was predicted, a k path given by the user and, when `sampling` is set, the number of k points. */
  function qualifier(record,ui=(zh,en)=>en,{sampling=true}={}){
    const band=record?.band,parts=[];
    if(band){
      if(band.n_spin===2||band.raw_eigenvalues_ev?.length===2||band.eigenvalues_ev?.length===2)parts.push(ui('双自旋','two spin channels'));
      const geometry=String(band.geometry_source||'');
      if(band.material_library?.reused)parts.push(ui('材料库输入','library input'));
      else if(/^qe-relaxed/i.test(geometry))parts.push(ui('QE 弛豫结构','QE-relaxed'));
      else if(/unrelaxed/i.test(geometry))parts.push(ui('未弛豫','unrelaxed'));
      if(/given by the user|explicit/i.test(String(band.calculation_parameters?.kpath_source||'')))parts.push(ui('自定义路径','custom path'));
      if(sampling&&Array.isArray(band.kpath_x))parts.push(band.kpath_x.length+' k');
    }
    return parts.join(' · ');
  }
  /* One line per calculation, in one scheme: number, material, what was calculated, what distinguishes it, and
     the outcome when it is anything other than completed:
       "3. GaAs — 能带预测 · 未弛豫"   "4. GaAs — 能带预测 · 双自旋 · 未弛豫"   "5. MoS₂ · slab — 结构弛豫 · 未收敛"
     A generated candidate is one entry of its batch and is named by formula and number: "7. MoSSe · 候选 02".
     `distinguish` adds the k-point count for records that would otherwise read the same. */
  const optionLabel=(record,{identity,action,status,ui=(zh,en)=>en,distinguish=false})=>{
    const candidate=!!record?.candidateId&&!!formulaOf(record)&&!stackName(record);
    const detail=candidate?'':[action,qualifier(record,ui,{sampling:distinguish})].filter(Boolean).join(' · ');
    const outcome=record?.status==='completed'?'':status;
    return `${record.sequence}. ${materialName(record,identity,ui)}${detail?' — '+detail:''}${outcome?' · '+outcome:''}`;
  };

  /* ---------- unit cell geometry ---------- */
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2],cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const norm=a=>Math.sqrt(dot(a,a)),scale=(a,s)=>[a[0]*s,a[1]*s,a[2]*s],subtract=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
  const validLattice=lattice=>Array.isArray(lattice)&&lattice.length===3&&lattice.every(row=>Array.isArray(row)&&row.length===3&&row.every(value=>Number.isFinite(Number(value))));
  function cellMetrics(lattice){
    if(!validLattice(lattice))return null;
    const [a,b,c]=lattice.map(row=>row.map(Number)),lengths=[norm(a),norm(b),norm(c)];
    if(lengths.some(length=>!(length>0)))return null;
    const angle=(u,v)=>Math.acos(Math.max(-1,Math.min(1,dot(u,v)/(norm(u)*norm(v)))))*180/Math.PI;
    return {a:lengths[0],b:lengths[1],c:lengths[2],alpha:angle(b,c),beta:angle(a,c),gamma:angle(a,b),volume:Math.abs(dot(a,cross(b,c)))};
  }
  const cartesian=(lattice,frac)=>[0,1,2].map(axis=>frac[0]*Number(lattice[0][axis])+frac[1]*Number(lattice[1][axis])+frac[2]*Number(lattice[2][axis]));
  /* Copies of atoms lying on a cell face, edge or corner, so the drawn cell is complete. */
  function boundaryImages(structure,tolerance=1e-3){
    const images=[];
    for(const site of structure?.sites||[]){
      const frac=site.frac.map(Number),shifts=frac.map(value=>{const offset=value-Math.round(value);return Math.abs(offset)<tolerance?(Math.round(value)<=0?[0,1]:[0,-1]):[0];});
      for(const i of shifts[0])for(const j of shifts[1])for(const k of shifts[2])if(i||j||k)images.push({element:site.element,frac:[frac[0]+i,frac[1]+j,frac[2]+k]});
    }
    return images;
  }
  /* XYZ text of the recorded sites followed by their boundary copies; `images` lists the copies' atom indices. */
  function structureXYZ(structure){
    const sites=structure.sites,copies=sites.length<=400?boundaryImages(structure):[];
    const lines=[String(sites.length+copies.length),structure.formula||structure.name||'structure'];
    for(const site of [...sites,...copies]){const point=cartesian(structure.lattice,site.frac.map(Number));lines.push(`${site.element} ${point[0].toFixed(5)} ${point[1].toFixed(5)} ${point[2].toFixed(5)}`);}
    return {text:lines.join('\n'),images:copies.map((_,index)=>sites.length+index)};
  }
  const AXES=[['a','#e5484d'],['b','#30a46c'],['c','#3e63dd']];
  /* Lattice vectors drawn from the cell origin, labelled a, b and c. */
  function addAxes(viewer,lattice){
    if(!validLattice(lattice)||typeof viewer.addArrow!=='function')return;
    const shortest=Math.min(...lattice.map(row=>norm(row.map(Number))));
    lattice.forEach((row,index)=>{
      const vector=row.map(Number),[name,color]=AXES[index],end={x:vector[0],y:vector[1],z:vector[2]};
      viewer.addArrow({start:{x:0,y:0,z:0},end,radius:Math.max(.035,shortest*.012),radiusRatio:2.4,mid:1-Math.min(.25,.5/norm(vector)),color});
      const tip=scale(vector,1+Math.min(.12,.45/norm(vector)));
      viewer.addLabel?.(name,{position:{x:tip[0],y:tip[1],z:tip[2]},font:'sans-serif',fontSize:18,fontColor:color,backgroundColor:'white',backgroundOpacity:.86,borderThickness:0,padding:3,inFront:true,alignment:'center'});
    });
  }
  /* Invisible atoms on the eight cell corners, so fitting the view always includes the whole cell. */
  function addFrame(viewer,lattice){
    if(!validLattice(lattice))return;
    const lines=['8','cell'];
    for(let mask=0;mask<8;mask++){const point=cartesian(lattice,[mask&1,(mask>>1)&1,(mask>>2)&1]);lines.push(`H ${point[0].toFixed(5)} ${point[1].toFixed(5)} ${point[2].toFixed(5)}`);}
    viewer.addModel(lines.join('\n'),'xyz',{assignBonds:false})?.setStyle?.({},{});
  }
  /* Quaternion [x,y,z,w] of the rotation whose rows are the given orthonormal screen axes. */
  function quaternion(right,up,toward){
    const m=[right,up,toward],trace=m[0][0]+m[1][1]+m[2][2];let x,y,z,w;
    if(trace>0){const s=Math.sqrt(trace+1)*2;w=s/4;x=(m[2][1]-m[1][2])/s;y=(m[0][2]-m[2][0])/s;z=(m[1][0]-m[0][1])/s;}
    else if(m[0][0]>m[1][1]&&m[0][0]>m[2][2]){const s=Math.sqrt(1+m[0][0]-m[1][1]-m[2][2])*2;w=(m[2][1]-m[1][2])/s;x=s/4;y=(m[0][1]+m[1][0])/s;z=(m[0][2]+m[2][0])/s;}
    else if(m[1][1]>m[2][2]){const s=Math.sqrt(1+m[1][1]-m[0][0]-m[2][2])*2;w=(m[0][2]-m[2][0])/s;x=(m[0][1]+m[1][0])/s;y=s/4;z=(m[1][2]+m[2][1])/s;}
    else{const s=Math.sqrt(1+m[2][2]-m[0][0]-m[1][1])*2;w=(m[1][0]-m[0][1])/s;x=(m[0][2]+m[2][0])/s;y=(m[1][2]+m[2][1])/s;z=s/4;}
    return [x,y,z,w];
  }
  /* Screen axes for looking along lattice vector `axis` (0, 1 or 2), or an oblique overview for 'default'. */
  function viewAxes(lattice,axis){
    const rows=lattice.map(row=>row.map(Number));
    if(axis==='default'){
      // Look from between the three vectors, with c upright: the cell reads as a box.
      const up=scale(rows[2],1/norm(rows[2])),mix=[.86,.5,.36],raw=[0,1,2].map(k=>mix[0]*rows[0][k]/norm(rows[0])+mix[1]*rows[1][k]/norm(rows[1])+mix[2]*rows[2][k]/norm(rows[2]));
      let toward=scale(raw,1/norm(raw)),right=cross(up,toward);
      if(norm(right)<1e-6)return null;
      right=scale(right,1/norm(right));
      return [right,cross(toward,right),toward];
    }
    const toward=scale(rows[axis],1/norm(rows[axis])),reference=rows[(axis+1)%3];
    let right=subtract(reference,scale(toward,dot(reference,toward)));
    if(norm(right)<1e-6)return null;
    right=scale(right,1/norm(right));
    return [right,cross(toward,right),toward];
  }
  function orient(viewer,structure,axis='default'){
    if(!validLattice(structure?.lattice)||typeof viewer.getView!=='function'||typeof viewer.setView!=='function')return false;
    const axes=viewAxes(structure.lattice,axis);if(!axes)return false;
    const view=viewer.getView(),q=quaternion(...axes);
    viewer.setView([view[0],view[1],view[2],view[3],q[0],q[1],q[2],q[3]]);
    viewer.zoomTo();viewer.zoom(axis==='default'?.92:.96);viewer.render();
    return true;
  }
  const hexColor=value=>'#'+(Number(value)>>>0).toString(16).padStart(6,'0').slice(-6);
  function composition(structure){
    const counts=new Map();for(const site of structure?.sites||[])counts.set(site.element,(counts.get(site.element)||0)+1);
    return [...counts.entries()];
  }
  /* Element key and view shortcuts inside the viewer; both are rebuilt for each structure. */
  function decorate(host,viewer,structure,{ui,colors,onReset}){
    host.querySelector('.structure-legend')?.remove();
    const legend=document.createElement('div');legend.className='structure-legend';
    for(const [element,count] of composition(structure)){
      const item=document.createElement('span'),swatch=document.createElement('i');
      swatch.style.background=hexColor(colors?.[element]??0x8e8e93);
      item.append(swatch,document.createTextNode(element+' × '+count));legend.append(item);
    }
    host.append(legend);
    const tools=host.querySelector('.vtools');if(!tools)return;
    tools.querySelectorAll('[data-view-axis]').forEach(button=>button.remove());
    const reset=tools.querySelector('#btnResetView');
    ['a','b','c'].forEach((name,index)=>{
      const button=document.createElement('button');button.type='button';button.dataset.viewAxis=name;button.textContent=name;
      button.title=ui(`沿 ${name} 轴观察`,`View along ${name}`);button.setAttribute('aria-label',button.title);
      button.onclick=()=>orient(viewer,structure,index);tools.insertBefore(button,reset);
    });
    if(reset)reset.onclick=onReset;
  }
  const fixed=(value,digits)=>Number(value).toFixed(digits);
  /* Cell summary under the viewer: composition, lengths, angles, volume and the raw vectors. */
  function structureInfo(host,structure,ui){
    host.replaceChildren();
    const metrics=cellMetrics(structure?.lattice);if(!structure||!metrics)return;
    const head=document.createElement('div');head.className='cell-head';
    const title=document.createElement('strong');title.textContent=prettyFormula(structure.formula||structure.name||'',{reduce:false,order:true})||ui('结构','Structure');
    const count=document.createElement('span');count.textContent=structure.sites.length+ui(' 个原子 / 晶胞',' atoms per cell');
    head.append(title,count);
    const grid=document.createElement('dl');grid.className='cell-grid';
    const add=(label,value,unit)=>{const cell=document.createElement('div'),term=document.createElement('dt'),definition=document.createElement('dd'),suffix=document.createElement('small');
      term.textContent=label;definition.textContent=value;suffix.textContent=unit;definition.append(suffix);cell.append(term,definition);grid.append(cell);};
    add('a',fixed(metrics.a,4),' Å');add('b',fixed(metrics.b,4),' Å');add('c',fixed(metrics.c,4),' Å');
    add('α',fixed(metrics.alpha,2),'°');add('β',fixed(metrics.beta,2),'°');add('γ',fixed(metrics.gamma,2),'°');
    add(ui('体积','Volume'),fixed(metrics.volume,3),' Å³');
    const details=document.createElement('details'),summary=document.createElement('summary'),table=document.createElement('table');
    details.className='cell-vectors';summary.textContent=ui('晶格矢量（Å）','Lattice vectors (Å)');
    structure.lattice.forEach((row,index)=>{const line=document.createElement('tr'),name=document.createElement('th');name.textContent='abc'[index];line.append(name);
      for(const value of row){const cell=document.createElement('td');cell.textContent=fixed(value,5);line.append(cell);}table.append(line);});
    details.append(summary,table);host.append(head,grid,details);
  }

  /* ---------- relaxation steps ---------- */
  /* Every recorded step of one phase. Rows at or below the force target are marked. */
  function stepTable(host,phase,{ui,format,stepLabel}){
    host.replaceChildren();
    const points=phase?.points||[];if(!points.length){host.hidden=true;return;}
    host.hidden=false;
    const table=document.createElement('table'),head=document.createElement('thead'),body=document.createElement('tbody'),row=document.createElement('tr');
    for(const text of [stepLabel,ui('最大原子力 (eV/Å)','Max force (eV/Å)'),'ΔE (eV)',ui('能量 (eV)','Energy (eV)')]){const cell=document.createElement('th');cell.textContent=text;row.append(cell);}
    head.append(row);
    const target=Number.isFinite(phase.targetForce)?phase.targetForce:null;
    points.forEach((point,index)=>{
      const line=document.createElement('tr');
      if(index===points.length-1)line.className='final';
      if(target!==null&&Number.isFinite(point.force)&&point.force<=target)line.dataset.met='true';
      for(const value of [String(point.step),format(point.force),format(point.deltaEnergy),Number.isFinite(point.energy)?fixed(point.energy,6):format(point.energy)]){const cell=document.createElement('td');cell.textContent=value;line.append(cell);}
      body.append(line);
    });
    table.append(head,body);host.append(table);
    host.scrollTop=host.scrollHeight;
  }

  root.PerfumerResultsView=Object.freeze({parseFormula,prettyFormula,displayLabel,materialName,builtMaterial,candidateNumber,stackName,qualifier,actionLabel,optionLabel,cellMetrics,boundaryImages,structureXYZ,addFrame,addAxes,orient,decorate,structureInfo,stepTable});
  if(typeof module==='object')module.exports=root.PerfumerResultsView;
})(typeof window==='object'?window:globalThis);
