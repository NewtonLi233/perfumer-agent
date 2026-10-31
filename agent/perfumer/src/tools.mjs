import { Type } from '@earendil-works/pi-ai';
import { bandModelIdentity } from './material-config.mjs';
import { atomicMotionSummary } from './motion-summary.mjs';
import { sessionWorkspace, runTool } from './worker-runner.mjs';
import { createWorkspaceFileTools } from './workspace-tools.mjs';
import {bandAnalysisSummary} from './band-summary.mjs';
export { sessionWorkspace, runTool, SANDBOX_MODE } from './worker-runner.mjs';
/* ------------------------- pi AgentTool definitions ------------------------- */

const structureSpec = {
  type: "string",
  description:
    "Structure source: a built-in example name (GeSi / Si / Al), a path to " +
    "a structure JSON file, or an inline JSON object " +
    '{"lattice": 3x3, "sites": [{"element":"Si","frac":[0,0,0]}]} ' +
    "(fractional coords are the relaxation start positions). Chemical formulas and MP IDs are not file paths: first use search_material_library, then load_material_library_structure for a deliberately selected library record.",
};

export function createMaterialTools(session, geometry = {}, settings = {}) {
const execute = async (name, params, onUpdate, signal) => runTool(session, name,
  { ...(name === "relax_structure" ? { ai_steps: settings.ai_steps ?? 100, ai_step_mode: settings.ai_step_mode ?? "fixed" } : {}),
    ...params, ...(!['search_material_library', 'load_material_library_structure'].includes(name) && geometry.monolayer ? { require_monolayer: true } : {}),
    ...(!['search_material_library', 'load_material_library_structure'].includes(name) && geometry.vacuum_A && params.vacuum_A === undefined ? { vacuum_A: geometry.vacuum_A } : {}) },
  progress => onUpdate?.({ content: [{ type: "text", text: progress }], details: { progress } }), signal);
return [
  {
    name: 'search_material_library', label: 'Search installed material inputs',
    description: 'Search the installed input-only library by an integer chemical formula (including parentheses, e.g. Dy(HO)3 or Dy2H6O6) or exact MP ID. Formula ratios are reduced; composition candidates are NOT geometric matches. Returns a bounded page with record IDs, cell sizes and known input conditions, never reference outputs. Use before claiming a material is absent. Never replace an uploaded structure with a composition candidate.',
    parameters: Type.Object({query: Type.String({minLength:1,maxLength:256,description:'Chemical formula or exact mp-123 identifier; not a filename or natural-language request.'}),
      limit: Type.Optional(Type.Integer({minimum:1,maximum:20,description:'Candidate count per page; default 10.'})),
      offset: Type.Optional(Type.Integer({minimum:0,maximum:10000,description:'Use next_offset from an earlier result; default 0.'}))}, {additionalProperties:false}),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute('search_material_library', params, onUpdate, _signal);
      return {content:[{type:'text',text:JSON.stringify(result)}],details:result};
    },
  },
  {
    name: 'load_material_library_structure', label: 'Load a selected material input structure',
    description: 'Load an explicitly selected record_id returned by search_material_library. Writes only its input geometry to a new session JSON file and returns structure_path. Use that path in inspect_structure/predict_band_structure, and library_record_id to select this exact input configuration. This is MP/VASP input provenance, not local QE verification. Only use when the user wants that library structure; do not substitute it for an uploaded CIF with the same formula.',
    parameters: Type.Object({record_id:Type.Integer({minimum:1,maximum:Number.MAX_SAFE_INTEGER,description:'Positive record_id returned by library search.'})}, {additionalProperties:false}),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute('load_material_library_structure', params, onUpdate, _signal);
      return {content:[{type:'text',text:JSON.stringify(result)}],details:result};
    },
  },
  {
    name: "inspect_structure", label: "Inspect expanded crystal and actual layers",
    description: "Read CIF with full symmetry expansion or JSON/POSCAR, count actual atoms/layers, and match the installed input-only material library. MUST use for uploaded structures. material_library reports matched, ambiguous, or none; a match is MP/VASP input provenance, not a locally converged QE calculation.",
    parameters: Type.Object({ structure_spec: Type.String({ description: structureSpec.description }) }),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute("inspect_structure", params, onUpdate, _signal);
      const { input_structure, ...summary } = result;
      return { content: [{ type: "text", text: JSON.stringify(summary) }], details: result };
    },
  },
  {
    name: "prepare_structure", label: "Extract and validate one bonded monolayer",
    description: "Extract one complete bonded 2D layer from the supplied structure, preserving in-plane lattice and within-layer geometry; normalize layer into xy and add vacuum. Produces NEW JSON and CIF paths. Must run when user requests monolayer from layered bulk. Returns actual before/after atom and layer counts; use returned structure_path for ALL subsequent tools. Ambiguous nonlayered cuts are refused.",
    parameters: Type.Object({ structure_spec: Type.String({ description: structureSpec.description }),
      vacuum_A: Type.Optional(Type.Number({ description: "Total empty gap between slabs in Angstrom; default 20, not the cell c length." })),
      layer_index: Type.Optional(Type.Integer({ description: "Zero-based connected layer index; default first layer when compositions agree." })),
      normal_axis: Type.Optional(Type.Integer({ description: "Original cell axis perpendicular to layers: 0,1,2; default automatic." })) }),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute("prepare_structure", params, onUpdate, _signal);
      const { structure, ...summary } = result;
      return { content: [{ type: "text", text: JSON.stringify(summary) }], details: result };
    },
  },
  {
    name: "relax_structure",
    label: "Perfumer-relax model → Quantum ESPRESSO",
    description:
      "Two-phase relaxation of a crystal (fixed lattice, positions only). Phase 1: " +
      "Perfumer-relax model under the configured step count/mode (ai_steps). Phase 2: " +
      "REAL Quantum ESPRESSO pw.x DFT relax to the tight target -- runs automatically once the AI " +
      "phase converges. If ai_converged=false, report the unfinished convergence; do not silently repeat or extend a fixed-step run. " +
      "With user authorization, continue_relax=true resumes the same structure. Returns the " +
      "relaxed structure, per-phase trajectories, QE input/output paths and verified convergence. Only converged=true permits relaxed band prediction. ML and DFT total-energy references differ; report energy changes separately.",
    parameters: Type.Object({
      structure_spec: Type.String({ description: structureSpec.description }),
      fmax: Type.Optional(Type.Number({
        description: "final force convergence threshold in eV/A, default 0.05" })),
      ai_steps: Type.Optional(Type.Integer({
        description: `AI optimizer steps; configured default ${settings.ai_steps ?? 100}. Omit to use the user's saved setting.` })),
      ai_step_mode: Type.Optional(Type.Union([Type.Literal("fixed"), Type.Literal("budget")], {
        description: `Configured default ${settings.ai_step_mode ?? 'fixed'}: fixed runs every requested step even after early convergence; budget permits early stop. Omit unless user asks to override.` })),
      continue_relax: Type.Optional(Type.Boolean({
        description: "resume the AI phase from this session's last relaxed structure" })),
      monolayer: Type.Optional(Type.Boolean({ description: "Ensure actual single-layer input before any calculation, including extraction if needed." })),
      vacuum_A: Type.Optional(Type.Number({ description: "Empty inter-slab gap for monolayer preparation, default 20 Angstrom." })),
    }),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute("relax_structure", params, onUpdate, _signal);
      const ph = result.phases || [];
      const ai = ph[0] || {}, rf = ph[1] || {};
      let text =
        `Perfumer-relax model: ${ai.steps ?? "?"}/${result.ai_steps_requested} steps (${result.ai_step_mode}), ${ai.converged ? "converged" : "NOT converged"}. `;
      text += result.refinement_run
        ? `QE DFT relax: ${rf.steps ?? 0} ionic steps, converged=${result.converged}, final QE fmax=${result.fmax_final_ev_per_A} eV/A. `
        : "QE has not run yet. ";
      text += `Perfumer-relax model dE=${result.ai_energy_change_ev} eV; QE dE=${result.qe_energy_change_ev ?? "unavailable"} eV (different references). `;
      if (result.converged) text += "Verified QE geometry saved; use_relaxed=true is now permitted. ";
      if (result.structure_preparation) text += "Structure preparation: " + JSON.stringify(result.structure_preparation) + " ";
      if (result.artifacts) text += "QE artifacts: " + JSON.stringify(result.artifacts) + " ";
      text += 'Atomic motion: '+JSON.stringify(atomicMotionSummary(result.atomic_motion))+' ';
      if (result.advice) text += " " + result.advice;
      return { content: [{ type: "text", text }], details: result };
    },
  },
  {
    name: "predict_band_structure",
    label: bandModelIdentity().label,
    description: bandModelIdentity().label+": predict and plot 12 consecutive fixed global energy ranks per scalar or collinear spin channel. For ordinary requests, omit requested_band_indices, convention and physical_conditions: the worker constructs the standard model target protocol and records defaults and overrides. After relaxation it carries a source basis only through verified geometry lineage; QE UPF electron counts/ranks never directly replace model request values. Do not ask the user for routine technical parameters. Explicit advanced overrides or complete fixed-rank input JSON remain supported. Archived geometry/path/known conditions are preserved. Report the resulting plot and defined numerical metrics directly; name requested-group separation model band separation. Preserve validity and eligibility in details without adding routine disclaimer paragraphs. Raw energies are never shifted or sorted after inference.",
    parameters: Type.Object({
      structure_spec: Type.String({ description: structureSpec.description }),
      convention: Type.Optional(Type.Union([Type.Literal("vb"), Type.Literal("fermi")], {
        description: "Advanced explicit reference override. Omit for automatic selection or reuse of a recorded reference. The worker chooses vb/fermi; the language model must not invent a choice or ask for this routine parameter.",
      })),
      requested_band_indices: Type.Optional(Type.Array(Type.Array(Type.Integer({minimum:1}),{minItems:12,maxItems:12}),{minItems:1,maxItems:2,description:"Advanced explicit window override: exactly 12 consecutive one-based global ranks per channel. Omit for automatic worker selection; do not ask the user to fill these routine technical values. Recorded ranks in a complete input are preserved."})),
      n_spin: Type.Optional(Type.Integer({minimum:1,maximum:2,description:"1 scalar (custom default), 2 collinear up/down. Preserve explicit archived channels."})),
      physical_conditions: Type.Optional(Type.Object({}, {additionalProperties:true,description:"Advanced explicit model target conditions and parallel known_mask. Omit for the backend's documented standard protocol; do not invent a custom condition set."})),
      kpath_frac: Type.Optional(Type.Array(Type.Array(Type.Number(),{minItems:3,maxItems:3}),{minItems:1,maxItems:10000})),
      n_kpoints: Type.Optional(Type.Number({
        description: "Omit to reuse the complete matched library path. Otherwise automatic path defaults to 60; custom counts require library_mode=off." })),
      use_relaxed: Type.Optional(Type.Boolean({
        description: "True requires the verified final QE geometry; the model request basis is resolved independently from QE UPF counts. False uses original inputs. Omit: reuse a matched library input, otherwise require QE. Use true after an explicitly requested relaxation." })),
      library_mode: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('off'), Type.Literal('required')], {
        description: "auto matches original input (default); off allows user-requested custom conditions/path; required refuses unmatched input." })),
      library_record_id: Type.Optional(Type.Integer({description: "Select an input record returned by inspect_structure when the same geometry has multiple distinct input configurations."})),
      monolayer: Type.Optional(Type.Boolean({ description: "Use an actual prepared single-layer structure." })),
      vacuum_A: Type.Optional(Type.Number()),
    }),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute("predict_band_structure", params, onUpdate, _signal);
      const a = result.analysis;
      const text = (result.model_version||bandModelIdentity().label)+': ' +
        bandAnalysisSummary(result,'en') +
        ` Most dispersive requested global rank: ${result.requested_band_indices?.[a.most_dispersive_spin||0]?.[a.most_dispersive_band] ?? 'unavailable'}; channel ${result.channel_ids?.[a.most_dispersive_spin||0] ?? 'scalar'} ` +
        `(span ${a.band_dispersion_ev[a.most_dispersive_band]} eV). ` +
        (result.n_spin>1?` Most-dispersive spin channel: ${a.most_dispersive_spin}; complete per-spin analysis: ${JSON.stringify(a.spin_channels)}. `:'') +
        `Geometry: ${result.material_library?.reused ? 'input geometry' : result.geometry_source}; ${result.band_engine}. Model release: ${result.model_provenance?.model_release_version ?? 'unavailable'}. ` +
        `Analysis: ${JSON.stringify(a)}. ` +
        `The full eigenvalue table is returned and rendered by the frontend.`;
      return { content: [{ type: "text", text }], details: result };
    },
  },
];
}
export const TOOL_DEFS = createMaterialTools("web");

/* User-authored geometry requests survive intervening upload/read turns. */
export function structureIntent(userMessages) {
  const intent = {};
  for (const text of userMessages) {
    const choices = [...String(text).matchAll(/monolayer|single[- ]layer|单层|bulk|bilayer|multilayer|体相|块体|双层|多层/gi)];
    if (choices.length) {
      const last = choices.at(-1);
      intent.monolayer = /monolayer|single[- ]layer|单层/i.test(last[0]);
      if (/(?:extract|prepare|create|calculate|compute|convert|提取|制备|计算|转换|转成)[^。.!?]{0,40}(?:monolayer|single[- ]layer|单层)/i.test(text)) intent.monolayer = true;
      if (/(?:不要|不需要)\s*(?:转成|转换为|提取|计算)?\s*单层|(?:do not|don't)\s*(?:[^。.!?]{0,18})?(?:convert.{0,8}to|extract|prepare)\s*(?:a\s+)?monolayer/i.test(text)) intent.monolayer = false;
      if (/(?:改为|改算|改成|switch to|instead (?:use|calculate|compute))\s*(?:体相|块体|双层|多层|bulk|bilayer|multilayer)/i.test(text)) intent.monolayer = false;
    }
    const vacuum = String(text).match(/(?:vacuum(?:\s+gap)?|真空(?:层|厚度|间隔)?)\s*(?:of|=|:|为|设为)?\s*(\d+(?:\.\d+)?)\s*(?:Å|A\b|angstrom|埃)/i);
    if (vacuum) intent.vacuum_A = Number(vacuum[1]);
  }
  return intent;
}

export function workspaceTools(session) { return createWorkspaceFileTools(sessionWorkspace(session)); }
