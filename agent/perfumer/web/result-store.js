/* Per-conversation calculation records. Rebuilt from saved events on restore/import. */
(function(root){
  const structureOf=r=>r.relaxed_structure||r.structure||r.input_structure||null;
  function parseArgs(value){try{return typeof value==='string'?JSON.parse(value):value||{};}catch{return {};}}
  function create(session){
    const records=[],calls=new Map();let ordinal=0;
    function noteCall(event){
      const key=String(event.call_id||event.tool_call_id||'legacy-call-'+(++ordinal));
      const call={key,name:event.name,args:parseArgs(event.arguments),seq:event.seq,done:false};calls.set(key,call);return key;
    }
    function add(event){
      const r=event.result||{};
      const callId=event.call_id||event.tool_call_id;
      const call=callId?calls.get(String(callId)):[...calls.values()].find(item=>item.name===event.name&&!item.done);
      if(call)call.done=true;
      if(Array.isArray(r.candidates)&&r.candidates.length){
        let last=null;
        for(const [index,candidate] of r.candidates.entries()){
          const candidateId=String(candidate.candidate_id||'candidate-'+index),prefix=String(candidate.structure_path||'').replace(/\.json$/i,'');
          const downloads=(r.downloads||[]).filter(file=>prefix&&(file.path===prefix+'.json'||file.path?.startsWith(prefix+'-')||file.path===prefix+'.cif'||file.path===prefix+'.vasp'));
          const prediction=candidate.prediction||candidate.band_result||{};
          const data={...candidate,...prediction,structure:candidate.structure,input_structure:prediction.input_structure||candidate.structure,downloads,material_name:[candidate.formula,candidateId].filter(Boolean).join(' · ')};
          const record=add({...event,call_id:String(callId||call?.key||event.seq||'legacy')+':'+candidateId,name:'candidate',status:candidate.screen_status==='failed'?'failed':event.status,result:data});
          if(record){record.name=data.material_name;record.tool=event.name;record.band=prediction.eigenvalues_ev?prediction:null;record.bandUrl=downloads.find(file=>file.path===prefix+'-bands.json')?.url||null;record.candidateId=candidateId;record.source=String(candidate.structure_path||call?.args.structure_spec||'');last=record;}
        }
        return last;
      }
      const structure=structureOf(r),band=event.name==='predict_band_structure'&&r.eigenvalues_ev?r:null;
      const relax=['relax_structure','continue_relax'].includes(event.name)&&(r.trajectory||r.atomic_motion||r.phases)?r:null;
      const failedCalculation=(event.isError||['failed','cancelled','interrupted'].includes(event.status))&&['inspect_structure','prepare_structure','relax_structure','continue_relax','predict_band_structure','generate_material_candidates','screen_material_candidates'].includes(event.name);
      if(!structure&&!band&&!relax&&!failedCalculation)return null;
      const key=String(callId||call?.key||'legacy-result-'+(event.seq??++ordinal));
      const id=String(session||'unsaved')+':'+String(event.run_id||'history')+':'+key;
      if(records.some(item=>item.id===id))return records.find(item=>item.id===id);
      const args=call?.args||{},source=r.input_path||r.structure_path||r.source_path||args.structure_path||args.structure_spec||args.input_path||args.path||args.file||r.material_library?.material_id||'';
      const status=event.status&&event.status!=='completed'?event.status:(event.isError?'failed':relax&&r.converged!==true?'unconverged':'completed');
      const artifacts={...r.artifact_urls};for(const file of r.downloads||[])if(typeof file.url==='string')artifacts[file.filename||file.label||file.path]=file.url;
      const record={id,session,callId:key,runId:event.run_id||null,sequence:records.length+1,name:structure?.name||r.material_name||r.formula||structure?.formula||'',formula:structure?.formula||r.formula||'',source:String(source),fingerprint:r.structure_fingerprint||null,structure,band,relax,motion:relax?(relax.atomic_motion??null):undefined,result:r,tool:event.name,status,artifacts,timestamp:event.timestamp||null};
      records.push(record);return record;
    }
    return {session,records,noteCall,add};
  }
  root.PerfumerResultStore={create,structureOf};
  if(typeof module==='object')module.exports=root.PerfumerResultStore;
})(typeof window==='object'?window:globalThis);
