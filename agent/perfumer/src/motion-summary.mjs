/** Bounded facts for the LLM and persistent memory; full atom tables stay in artifacts. */
export function atomicMotionSummary(motion, {historical=false,compact=false}={}) {
  if(!motion?.available) return {available:false,reason:motion?.reason||'not_recorded'};
  const finite=value=>typeof value==='number'&&Number.isFinite(value);
  // Rounding is exclusively for memory/display; recorded results and exports
  // retain their original precision. Significant digits also preserve tiny MIC
  // displacements without accidentally turning them into exact zero.
  const number=value=>compact&&finite(value)?Number(value.toPrecision(6)):value;
  const vector=value=>Array.isArray(value)&&value.length===3&&value.every(finite)?value.map(number):null;
  const stages=(motion.stages||[]).filter(stage=>['total','ai','qe'].includes(stage.id)).slice(0,3).map(stage=>({
    id:stage.id,target:stage.target,verified:!historical&&stage.verified===true,
    n_atoms:stage.n_atoms,
    summary:Object.fromEntries(Object.entries(stage.summary||{}).filter(([key,value])=>
      ['max_displacement_A','mean_displacement_A','rms_displacement_A','max_atom_index'].includes(key)&&finite(value))
      .map(([key,value])=>[key,key==='max_atom_index'?value:number(value)])),
    largest_atoms:(stage.atoms||stage.largest_atoms||[]).filter(atom=>finite(atom.displacement_A)&&vector(atom.displacement_cart_A))
      .slice().sort((a,b)=>b.displacement_A-a.displacement_A).slice(0,compact?1:3).map(atom=>({
        index:atom.index,element:atom.element,displacement_A:number(atom.displacement_A),
        displacement_cart_A:vector(atom.displacement_cart_A),unit_direction_cart:vector(atom.unit_direction_cart)
      }))
  }));
  return {available:stages.length>0,method:motion.method,unit:'angstrom',
    interpretation:compact
      ? 'Net MIC, not path length/velocity; Cartesian directions, saved atom order. Tiny values may be QE printing precision.'
      : 'Endpoint net displacements under minimum-image convention; not a dynamics trajectory or velocity. Cartesian directions; atoms matched by saved order. QE printed positions and cells are rounded: very small displacements can be printing precision, not resolved physical movement.',
    ...(compact?{summary_significant_digits:6}:{}),
    trajectory_available:motion.trajectory_available===true,
    recorded_trend_points:motion.trend?.length??motion.recorded_trend_points??0,stages};
}

/** Plain-text retrieval excerpt: keep every recorded phase, never cut a vector/JSON. */
export function atomicMotionSearchExcerpt(motion,{maxChars=500,prefix=''}={}) {
  const summary=atomicMotionSummary(motion,{compact:true});
  if(!summary.available)return `${prefix}atomic_motion unavailable: ${summary.reason}`;
  const numeric=value=>typeof value==='number'&&Number.isFinite(value)?String(Number(value.toPrecision(4))):'?';
  const vector=value=>Array.isArray(value)?`[${value.map(numeric).join(',')}]`:'unknown';
  const header='net MIC Å; rounded; max/mean/rms; dir=Cartesian unit';
  for(let level=0;level<5;level++){
    const rows=summary.stages.map(stage=>{
      const s=stage.summary,atom=stage.largest_atoms[0],status=stage.verified?'QE-verified':'candidate';
      if(level===4)return `${stage.id} ${status}`;
      const stats=level>=3?`max=${numeric(s.max_displacement_A)}`
        :`${numeric(s.max_displacement_A)}/${numeric(s.mean_displacement_A)}/${numeric(s.rms_displacement_A)}`;
      return `${stage.id} ${stats}${level<2&&atom?` #${atom.index}${atom.element} dir=${vector(atom.unit_direction_cart)}`:''} ${status}`;
    });
    const text=`${level===4?'':prefix}${level>=3?'net MIC Å':header}; ${rows.join('; ')}`;
    if(text.length<=maxChars)return text;
  }
  return 'Atomic motion is recorded; increase maxChars for all stage details.';
}
