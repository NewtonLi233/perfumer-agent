import { Type } from '@earendil-works/pi-ai';
import { bandModelIdentity } from './material-config.mjs';
import { atomicMotionSummary } from './motion-summary.mjs';
import { sessionWorkspace, runTool } from './worker-runner.mjs';
import { createWorkspaceFileTools } from './workspace-tools.mjs';
import {bandToolText} from './band-summary.mjs';
import {STRUCTURE_FORMATS} from './workspace-boundary.mjs';
export { sessionWorkspace, runTool, SANDBOX_MODE } from './worker-runner.mjs';
/* ------------------------- pi AgentTool definitions ------------------------- */

const structureSpec = {
  type: "string",
  description:
    "Structure source: a built-in example name (GaAs / GeSi / Si / Al), a file path in this conversation " +
    "(uploads/<name> or a structure_path returned by a tool; " + STRUCTURE_FORMATS + "), or an inline JSON object " +
    '{"lattice": 3x3, "sites": [{"element":"Si","frac":[0,0,0]}]} ' +
    "(fractional coords are the relaxation start positions). Chemical formulas and MP IDs are not file paths: first use search_material_library, then load_material_library_structure for a deliberately selected library record.",
};

// These take a structure as it is: the conversation's monolayer request and vacuum do not apply to them.
const WHOLE_STRUCTURE_TOOLS = ['search_material_library', 'load_material_library_structure', 'build_heterostructure', 'make_supercell'];
const rounded = (value, digits = 3) => typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(digits)) : value;

/** What the model reads after inspect_structure: the facts it reports, not record hashes or atom index lists. */
export function inspectionSummary(result = {}) {
  const library = result.material_library || {};
  const text = {formula: result.reduced_formula || result.formula, atoms_in_cell: result.n_atoms, cell_formula: result.formula,
    cell_lengths_A: result.cell_lengths_A?.map(value => rounded(value)), cell_angles_deg: result.cell_angles_deg?.map(value => rounded(value, 2)),
    layer_count: result.layer_count ?? 'none (three-dimensional crystal or not separate layers)', interpretation: result.interpretation};
  for (const key of ['thickness_A', 'vacuum_gap_A']) if (typeof result[key] === 'number') text[key] = rounded(result[key]);
  if (Array.isArray(result.interlayer_gaps_A)) text.interlayer_gaps_A = result.interlayer_gaps_A.map(value => rounded(value));
  if (Array.isArray(result.layer_formulas)) text.layers_bottom_to_top = result.layer_formulas;
  else if (Array.isArray(result.components) && result.components.length <= 12)
    text.components = result.components.map(part => ({formula: part.formula, dimension: part.dimension, atoms: part.indices?.length}));
  text.material_library = {status: library.status || 'none',
    ...(Array.isArray(library.matches) && library.matches.length ? {records: library.matches.slice(0, 8).map(match => ({record_id: match.record_id, ...(match.mp_id ? {mp_id: match.mp_id} : {})}))} : {})};
  return text;
}

export function createMaterialTools(session, geometry = {}, settings = {}) {
const execute = async (name, params, onUpdate, signal) => runTool(session, name,
  { ...(name === "relax_structure" ? { ai_steps: settings.ai_steps ?? 100, ai_step_mode: settings.ai_step_mode ?? "fixed" } : {}),
    ...params, ...(!WHOLE_STRUCTURE_TOOLS.includes(name) && geometry.monolayer ? { require_monolayer: true } : {}),
    ...(!WHOLE_STRUCTURE_TOOLS.includes(name) && geometry.vacuum_A && params.vacuum_A === undefined ? { vacuum_A: geometry.vacuum_A } : {}) },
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
    description: 'Load an explicitly selected record_id returned by search_material_library. Writes only its input geometry to a new session JSON file and returns structure_path. Use that path in inspect_structure/predict_band_structure, and library_record_id to select this exact input configuration. Use it when the user wants that library structure; an uploaded CIF with the same formula keeps priority.',
    parameters: Type.Object({record_id:Type.Integer({minimum:1,maximum:Number.MAX_SAFE_INTEGER,description:'Positive record_id returned by library search.'})}, {additionalProperties:false}),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute('load_material_library_structure', params, onUpdate, _signal);
      return {content:[{type:'text',text:JSON.stringify(result)}],details:result};
    },
  },
  {
    name: "inspect_structure", label: "Inspect expanded crystal and actual layers",
    description: "Read a structure file (" + STRUCTURE_FORMATS + "; CIF symmetry is expanded), count its atoms and layers, and match the installed input-only material library. Use for every uploaded structure. material_library reports matched, ambiguous or none; a match supplies the original MP/VASP input.",
    parameters: Type.Object({ structure_spec: Type.String({ description: structureSpec.description }) }),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute("inspect_structure", params, onUpdate, _signal);
      return { content: [{ type: "text", text: JSON.stringify(inspectionSummary(result)) }], details: result };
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
    name: "build_heterostructure", label: "Stack layers into a heterostructure",
    description: "Stack two to four 2D layers into one slab: a van der Waals heterostructure or a bilayer. Give the layers from bottom to top as structure files (monolayers, or layered bulk crystals from which one layer is taken). The tool puts the layers on one in-plane lattice (strain reported; a supercell when 1x1 does not match), orients them, places them in the chosen stacking, sets the interlayer gap from van der Waals radii and adds vacuum. Returns structure_path for relax_structure and predict_band_structure plus the stacking, interlayer distance and strain to report. Always use this tool for stacked layers; never write stacked coordinates by hand.",
    parameters: Type.Object({
      layers: Type.Array(Type.String({ description: structureSpec.description }), { minItems: 2, maxItems: 4, description: "Layer structures from bottom to top." }),
      stacking: Type.Optional(Type.String({ description: "Registry of each layer on the one below. Aligned layers (R-type): AB (default; upper cation above lower anion, 3R-like, Bernal for graphene), AA (every atom above its counterpart), BA (upper anion above lower cation). One layer rotated by 180 degrees (H-type): AA' (2H-like; cation above anion and anion above cation), AB' (cation above cation), A'B (anion above anion). 3R, R and 2H, H are accepted names for AB and AA'." })),
      upper_atom: Type.Optional(Type.String({ description: "Element of the upper layer that sits directly above lower_atom, e.g. W. Overrides the stacking's choice." })),
      lower_atom: Type.Optional(Type.String({ description: "Element of the lower layer under upper_atom, e.g. Se." })),
      twist_deg: Type.Optional(Type.Number({ description: "Rotation of the upper layer that keeps the cell commensurate: 0 or 180 (multiples of 60 for hexagonal, 90 for square lattices). Overrides the stacking's rotation." })),
      shift_frac: Type.Optional(Type.Array(Type.Number(), { minItems: 2, maxItems: 2, description: "Extra in-plane shift of the upper layer in fractional cell coordinates, e.g. [0.333, 0.667]." })),
      interlayer_gap_A: Type.Optional(Type.Number({ description: "Empty gap between the facing atomic planes in Angstrom (about 3.0-3.7 for van der Waals layers). Omit for the van der Waals contact distance." })),
      interlayer_distance_A: Type.Optional(Type.Number({ description: "Alternative to interlayer_gap_A: distance between the middle planes of adjacent layers in Angstrom (metal plane to metal plane, about 6.2-7.0 for MX2)." })),
      vacuum_A: Type.Optional(Type.Number({ description: "Total vacuum above the stack in Angstrom. Omit for the default (at least 20, enough for the QE 2D relaxation)." })),
      lattice: Type.Optional(Type.Union([Type.Literal('average'), Type.Literal('lower'), Type.Literal('upper')], { description: "In-plane lattice of the stack: the average of the layers (default), or the lower or upper layer's own lattice." })),
      max_strain_percent: Type.Optional(Type.Number({ description: "Largest in-plane strain allowed on a layer, default 5." })),
    }, { additionalProperties: false }),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute("build_heterostructure", params, onUpdate, _signal);
      const { structure, inspection, preparation, ...rest } = result;
      const summary = { structure_path: result.structure_path, ...result.heterostructure, layers: result.heterostructure?.layers?.map(({ site_indices, z_range_A, source_lattice, taken_from_layers, ...layer }) => layer) };
      return { content: [{ type: "text", text: JSON.stringify(summary) + " Use structure_path for relax_structure or predict_band_structure (use_relaxed=false predicts this unrelaxed stack). Report the stacking, interlayer distance and strain." }], details: result };
    },
  },
  {
    name: "make_supercell", label: "Repeat a cell into a supercell",
    description: "Repeat a structure along its lattice vectors and save the larger cell as a new file. Returns structure_path. Use it when a cell is too small for band prediction (BAND_CELL_TOO_SMALL) or when the user asks for a supercell; band structures of a supercell are folded into its smaller Brillouin zone.",
    parameters: Type.Object({ structure_spec: Type.String({ description: structureSpec.description }),
      repeat: Type.Array(Type.Integer({ minimum: 1, maximum: 8 }), { minItems: 3, maxItems: 3, description: "Repeats along a, b and c, e.g. [2, 2, 2]; use 1 along the vacuum direction of a slab." }) }, { additionalProperties: false }),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute("make_supercell", params, onUpdate, _signal);
      const summary = { structure_path: result.structure_path, formula: result.formula, atoms_in_cell: result.n_atoms, repeat: result.preparation?.repeat, cell_lengths_A: result.cell_lengths_A?.map(value => rounded(value)) };
      return { content: [{ type: "text", text: JSON.stringify(summary) }], details: result };
    },
  },
  {
    name: "relax_structure",
    label: "Perfumer-relax model → Quantum ESPRESSO",
    description:
      "Two-phase relaxation of a crystal (fixed lattice, positions only). Phase 1: " +
      "Perfumer-relax model under the configured step count/mode (ai_steps). Phase 2: " +
      "Quantum ESPRESSO pw.x relaxation to the tight target, which runs automatically once the AI " +
      "phase converges. If ai_converged=false, report it and ask before extending a fixed-step run. " +
      "With user authorization, continue_relax=true resumes the same structure. Returns the " +
      "relaxed structure, per-phase trajectories, QE input/output paths and verified convergence. converged=true enables band prediction on the relaxed structure. Report the two energy changes separately (different energy zeros).",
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
        : "Quantum ESPRESSO has not run (the model phase did not reach its force target). ";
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
    description: bandModelIdentity().label+": predict and plot 12 bands per spin channel (six occupied, six empty) along the high-symmetry path, and report the band gap, gap type, the bands and k points of the valence band maximum and conduction band minimum, and the smallest direct gap. For ordinary requests pass only structure_spec; the worker selects the band window, the energy zero and the standard path (in-plane for a slab or 2D layer). Pass kpath when the user wrote a path. Cells with fewer than 12 valence electrons return BAND_CELL_TOO_SMALL (make_supercell builds a larger cell).",
    parameters: Type.Object({
      structure_spec: Type.String({ description: structureSpec.description }),
      convention: Type.Optional(Type.Union([Type.Literal("vb"), Type.Literal("fermi")], {
        description: "Leave unset; the worker selects it. This is the model's target, not a display option: fermi is for metals, and on a semiconductor it produces a metal-like spectrum. Set it only for a complete band input from the user that uses it.",
      })),
      requested_band_indices: Type.Optional(Type.Array(Type.Array(Type.Integer({minimum:1}),{minItems:12,maxItems:12}),{minItems:1,maxItems:2,description:"12 consecutive one-based band numbers per channel. Omit; the worker selects them. Pass only values the user gave."})),
      n_spin: Type.Optional(Type.Integer({minimum:1,maximum:2,description:"Leave unset (1, non-magnetic). 2 gives separate up and down channels for a magnetic material; on a non-magnetic material it changes the predicted gap."})),
      physical_conditions: Type.Optional(Type.Object({}, {additionalProperties:true,description:"Model input conditions with a parallel known_mask. Omit for the standard conditions; pass only values the user gave."})),
      kpath: Type.Optional(Type.String({maxLength:20000,description:"The k path as the user wrote it, unchanged: point names ('Γ-M-K-Γ'; '|' starts a new segment), names with fractional coordinates ('Γ(0,0,0)-M(0.5,0,0)-K(1/3,1/3,0)'), or a Quantum ESPRESSO K_POINTS crystal_b block. Omit for the standard path."})),
      kpath_frac: Type.Optional(Type.Array(Type.Array(Type.Number(),{minItems:3,maxItems:3}),{minItems:1,maxItems:10000,description:"Explicit k points in fractional reciprocal coordinates, used as listed. A short list made only of high-symmetry points is taken as the vertices of a path and sampled along the segments between them. For a path the user wrote, pass kpath."})),
      n_kpoints: Type.Optional(Type.Number({
        description: "Number of k points along the path, 10-400; default 60. Omit unless the user asks for a sampling density." })),
      use_relaxed: Type.Optional(Type.Boolean({
        description: "true: the structure from the converged QE relaxation (an error when there is none). false: the structure as supplied. Omit: a matched library input, else the verified relaxed structure when this structure has one, else the structure as supplied." })),
      library_mode: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('off'), Type.Literal('required')], {
        description: "auto matches original input (default); off allows user-requested custom conditions/path; required refuses unmatched input." })),
      library_record_id: Type.Optional(Type.Integer({description: "Select an input record returned by inspect_structure when the same geometry has multiple distinct input configurations."})),
      monolayer: Type.Optional(Type.Boolean({ description: "Use an actual prepared single-layer structure." })),
      vacuum_A: Type.Optional(Type.Number()),
    }),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute("predict_band_structure", params, onUpdate, _signal);
      const text = bandToolText(result, result.model_version||bandModelIdentity().label);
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
    // Stacking monolayers into a heterostructure asks for the stack, not for one layer of it.
    if (/hetero-?structure|hetero-?bilayer|hetero-?junction|van der waals stack|异质结|异质结构|异质双层/i.test(String(text))) intent.monolayer = false;
    else if (choices.length) {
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
