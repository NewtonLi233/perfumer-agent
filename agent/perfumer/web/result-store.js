/* Per-conversation calculation records. Rebuilt from saved events on restore/import. */
(function(root){
  const vector=value=>Array.isArray(value)&&value.length===3&&value.every(Number.isFinite);
  const usableStructure=value=>value&&Array.isArray(value.lattice)&&value.lattice.length===3&&value.lattice.every(vector)&&Array.isArray(value.sites)&&value.sites.length>0&&value.sites.every(site=>site&&typeof site.element==='string'&&site.element.trim()&&vector(site.frac));
  const structureOf=r=>[r.relaxed_structure,r.structure,r.input_structure].find(usableStructure)||null;
  const bandMatrix=value=>Array.isArray(value)&&value.length>0&&Array.isArray(value[0])&&value[0].length>0&&value.every(point=>Array.isArray(point)&&point.length===value[0].length&&point.every(Number.isFinite));
  const usableBands=r=>[r.raw_eigenvalues_ev,r.eigenvalues_ev].some(channels=>Array.isArray(channels)&&channels.some(bandMatrix));
  const recordedSteps=value=>Array.isArray(value)&&value.some(point=>point&&(Number.isFinite(point.energy_ev)||Number.isFinite(point.fmax_ev_per_A)));
  const hasRelaxation=r=>recordedSteps(r.trajectory)||recordedSteps(r.qe?.trajectory)||(r.atomic_motion?.available===true&&Array.isArray(r.atomic_motion.stages)&&r.atomic_motion.stages.some(stage=>Array.isArray(stage.atoms)&&stage.atoms.some(atom=>vector(atom?.start_cart_A)&&vector(atom?.end_unwrapped_cart_A)&&vector(atom?.displacement_cart_A))));
  const pendingStatus=status=>['pending','queued','running','cancelling'].includes(status);
  const failedStatus=status=>['failed','cancelled','interrupted'].includes(status);
  const panes=['p-band','p-struct','p-relax','p-motion','p-json'];
  function matchesPane(record,pane){
    if(!record)return false;
    if(pane==='p-band')return !!(record.band||record.bandUrl);
    if(pane==='p-relax'||pane==='p-motion')return !!record.relax;
    if(pane==='p-struct')return !!record.structure;
    return pane==='p-json';
  }
  const forPane=(records,pane)=>records.filter(record=>matchesPane(record,pane));
  const defaultPane=record=>record?.band||record?.bandUrl?'p-band':record?.relax?'p-relax':record?.structure?'p-struct':'p-json';
  function chooseForPane(records,pane,remembered,current){
    const available=forPane(records,pane);
    return available.find(record=>record.id===remembered)||available.find(record=>record.id===current)||available.findLast(record=>!failedStatus(record.status))||available.at(-1)||null;
  }
  function parseArgs(value){try{return typeof value==='string'?JSON.parse(value):value||{};}catch{return {};}}
  const text=value=>typeof value==='string'?value.trim():'';
  const sourceMaterialId=value=>text(value).replaceAll('\\','/').match(/(?:^|\/)materials_project\/(mp-\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i)?.[1]||'';
  function sourceLabel(value){
    const source=text(value);if(!source||source==='inline structure'||/^[{[]/.test(source))return '';
    if(sourceMaterialId(source))return sourceMaterialId(source);
    const filename=source.replaceAll('\\','/').split('/').at(-1).split(/[?#]/)[0];
    return filename.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[-_]/i,'');
  }
  function materialIdentity(result,structure,source){
    const selected=result.material_library?.selected_record||{},model=text(result.model_version)||text(result.model?.model_version)||text(result.model_provenance?.model_version)||text(result.provenance?.model_version);
    const meaningful=value=>{const name=text(value);return name&&name!==model&&!/^(?:Perfumer[- ]?(?:band|relax)(?: model)?(?: v[\d.]+)?|pooled_point[\w.-]*|input-[0-9a-f-]{16,}|inline structure|structure)$/i.test(name)?name:'';};
    const formula=text(structure?.formula)||text(result.formula)||text(selected.formula);
    const materialId=[result.material_id,result.mp_id,selected.material_id,selected.mp_id,result.material_library?.material_id,structure?.material_id,structure?.mp_id,source,sourceMaterialId(source)].map(text).find(value=>/^mp-\d+$/i.test(value))||'';
    const inputLabel=sourceLabel(source);
    return {name:meaningful(result.material_name)||meaningful(structure?.name)||formula||materialId||inputLabel,formula,materialId,sourceLabel:inputLabel,model};
  }
  function materialLabel(record){
    const name=record.name||record.formula||record.materialId||record.sourceLabel||'';
    const extra=record.materialId||record.sourceLabel||'';
    return name&&extra&&extra!==name&&extra.replace(/\.(?:json|cif|vasp|poscar)$/i,'')!==name&&!(record.candidateId&&name.includes(record.candidateId))?name+' · '+extra:name;
  }
  function create(session){
    const records=[],calls=new Map();let ordinal=0;
    function noteCall(event){
      const key=String(event.call_id||event.tool_call_id||'legacy-call-'+(++ordinal));
      const call={key,runId:event.run_id||null,name:event.name,args:parseArgs(event.arguments),seq:event.seq,done:false};calls.set(String(call.runId||'history')+':'+key,call);return key;
    }
    function add(event){
      const r=event.result||{};
      const callId=event.call_id||event.tool_call_id;
      const eligible=[...calls.values()].filter(item=>!event.run_id||item.runId===event.run_id||!item.runId);
      const call=callId?(calls.get(String(event.run_id||'history')+':'+String(callId))||eligible.findLast(item=>item.key===String(callId))) :eligible.find(item=>item.name===event.name&&!item.done);
      // A running update is not a calculation result, even if it includes an input structure.
      if(pendingStatus(event.status))return null;
      if(call)call.done=true;
      if(Array.isArray(r.candidates)&&r.candidates.length){
        let last=null,lastUsable=null;
        for(const [index,candidate] of r.candidates.entries()){
          const candidateId=String(candidate.candidate_id||'candidate-'+index),prefix=String(candidate.structure_path||'').replace(/\.json$/i,'');
          const downloads=(r.downloads||[]).filter(file=>prefix&&(file.path===prefix+'.json'||file.path?.startsWith(prefix+'-')||file.path===prefix+'.cif'||file.path===prefix+'.vasp'));
          const prediction=candidate.prediction||candidate.band_result||{};
          const data={...candidate,...prediction,structure:candidate.structure,input_structure:prediction.input_structure||candidate.structure,downloads,material_name:[candidate.formula,candidateId].filter(Boolean).join(' · ')};
          const candidateStatus=failedStatus(candidate.screen_status)||pendingStatus(candidate.screen_status)?candidate.screen_status:event.status;
          const record=add({...event,run_id:event.run_id||call?.runId,call_id:String(callId||call?.key||event.seq||'legacy')+':'+candidateId,name:'candidate',status:candidateStatus,result:data});
          if(record){record.name=data.material_name;record.tool=event.name;record.band=usableBands(prediction)?prediction:null;record.bandUrl=downloads.find(file=>file.path===prefix+'-bands.json')?.url||null;record.candidateId=candidateId;record.source=String(candidate.structure_path||call?.args.structure_spec||'');last=record;if(!failedStatus(record.status))lastUsable=record;}
        }
        return lastUsable||last;
      }
      const structure=structureOf(r),band=['predict_band_structure','candidate'].includes(event.name)&&usableBands(r)?r:null;
      const relax=['relax_structure','continue_relax'].includes(event.name)&&(structure||hasRelaxation(r))?r:null;
      // Failed calls without a usable product belong in the conversation's tool history.
      // Keeping them out of Results also prevents them from replacing a valid material.
      if(!structure&&!band&&!relax)return null;
      const key=String(callId||call?.key||'legacy-result-'+(event.seq??++ordinal));
      const runId=event.run_id||call?.runId||null;
      const id=String(session||'unsaved')+':'+String(runId||'history')+':'+key;
      if(records.some(item=>item.id===id))return records.find(item=>item.id===id);
      const args=call?.args||{},source=r.input_path||r.structure_path||r.source_path||args.structure_path||args.structure_spec||args.input_path||args.path||args.file||(typeof r.material==='string'?r.material:'')||r.material_library?.material_id||'';
      const status=event.status&&event.status!=='completed'?event.status:(event.isError?'failed':relax&&r.converged!==true?'unconverged':'completed');
      const artifacts={...r.artifact_urls};for(const file of r.downloads||[])if(typeof file.url==='string')artifacts[file.filename||file.label||file.path]=file.url;
      const record={id,session,callId:key,runId,sequence:records.length+1,...materialIdentity(r,structure,source),source:String(source),fingerprint:r.structure_fingerprint||null,structure,band,relax,motion:relax?(relax.atomic_motion??null):undefined,result:r,tool:event.name,status,artifacts,timestamp:event.timestamp||null};
      records.push(record);return record;
    }
    return {session,records,noteCall,add};
  }
  root.PerfumerResultStore={create,structureOf,materialIdentity,materialLabel,hasRelaxation,failedStatus,panes,matchesPane,forPane,defaultPane,chooseForPane};
  if(typeof module==='object')module.exports=root.PerfumerResultStore;
})(typeof window==='object'?window:globalThis);
