import {Type} from '@earendil-works/pi-ai';
import {runTool} from './tools.mjs';

export function createCandidateTools(session){
  return [{name:'generate_material_candidates',label:'Generate and screen virtual structures',
    description:'Generate a bounded, reproducible family of hypothetical crystal structures from an actual supplied parent by element substitution and optional isotropic strain. Preserve the supplied parent geometry as the baseline. Default substitutions include single-site mixed compositions before full replacement. For ordinary band screening, omit requested_band_indices and convention: the worker resolves each candidate automatically and records its assumptions. Do not ask for routine window/reference choices or assume substitutions preserve occupations. Explicit advanced overrides remain supported. Predict candidates on one common fractional k path and compare returned metrics; rank a requested gap/metallicity target only when the output marks it eligible. This is unrelaxed ML screening, not proof of stability, synthesis, a new phase or other uncomputed properties. Produces standard JSON/CIF/POSCAR inputs, full band outputs, CSV comparison and provenance. Obtain missing parent files by enabled web tools or ask for an upload; never invent a parent crystal from its formula.',
    parameters:Type.Object({
      structure_spec:Type.String({description:'An uploaded or downloaded structure path inside this conversation, exact inline structure JSON, or a built-in example explicitly selected by the user.'}),
      substitutions:Type.Optional(Type.Array(Type.Object({from:Type.String({description:'Parent element symbol.'}),to:Type.String({description:'Substitution element symbol.'}),site_indices:Type.Optional(Type.Array(Type.Integer({minimum:0}),{description:'Optional exact zero-based parent sites; omit to enumerate single-site and full replacements.'}))},{additionalProperties:false}),{maxItems:4})),
      isotropic_strains:Type.Optional(Type.Array(Type.Number({minimum:-0.1,maximum:0.1}),{maxItems:7,description:'Fractional lattice strain values; 0.02 expands each lattice vector by 2%. Default [0].'})),
      max_candidates:Type.Optional(Type.Integer({minimum:1,maximum:12,description:'Maximum total candidates, including the unchanged baseline. Default 6.'})),
      target_band_gap_ev:Type.Optional(Type.Number({minimum:0,maximum:20,description:'Optional band-gap target in eV. Ranking uses only metrics marked eligible; an automatically estimated band-group separation is not a verified gap.'})),
      target_metallic:Type.Optional(Type.Boolean({description:'Optional metallicity target; only evaluated when the returned metric is eligible. This is not experimental evidence.'})),
      convention:Type.Optional(Type.Union([Type.Literal('vb'),Type.Literal('fermi')],{description:'Advanced reference override. Omit for automatic selection for each candidate.'})),
      requested_band_indices:Type.Optional(Type.Array(Type.Array(Type.Integer({minimum:1}),{minItems:12,maxItems:12}),{minItems:1,maxItems:2,description:'Advanced one-based consecutive rank override. Omit for automatic selection for each candidate; an explicit supplied window is applied to all candidates as a stated hypothesis.'})),
      n_spin:Type.Optional(Type.Integer({minimum:1,maximum:2})),
      physical_conditions:Type.Optional(Type.Object({},{additionalProperties:true,description:'Explicit conditions with known_mask; omitted values remain unknown.'})),
      n_kpoints:Type.Optional(Type.Integer({minimum:10,maximum:100})),
      screen_bands:Type.Optional(Type.Boolean({description:'Predict and compare bands (default true); false generates structures and standard inputs only.'})),
    },{additionalProperties:false}),
    execute:async(_id,params,signal,onUpdate)=>{
      const result=await runTool(session,'generate_material_candidates',params,event=>onUpdate?.({content:[{type:'text',text:event.progress||JSON.stringify(event)}]}),signal);
      return {content:[{type:'text',text:JSON.stringify({candidate_count:result.candidate_count,screening:result.screening,
        candidates:result.candidates?.map(({candidate_id,formula,structure_path,provenance,screen_status,screen_error})=>({candidate_id,formula,structure_path,provenance,screen_status,screen_error})),
        generation_protocol:result.generation_protocol,limitations:result.limitations})}],details:result};
    },
  }];
}
