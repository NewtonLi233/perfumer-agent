import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attachDownloadUrls } from './downloads.mjs';
import { WORKSPACES_ROOT } from './paths.mjs';
import { atomicMotionSummary } from './motion-summary.mjs';
import { Type } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { TODO_CONTEXT, withAbortSignal } from "@earendil-works/pi-agent-core/harness/context";
// harness/tools is not in the package exports map -- import the built file directly
import {
  createBashTool, createReadTool, createWriteTool, createEditTool,
} from "../node_modules/@earendil-works/pi-agent-core/dist/harness/tools/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PYDIR = path.join(ROOT, "python");
const EXAMPLES = path.join(ROOT, "examples");
const WORKSPACES = WORKSPACES_ROOT;
const BWRAP = path.join(ROOT, "..", "bin", "extract", "usr", "bin", "bwrap");
const PY = process.env.PERFUMER_PYTHON || (process.platform === "win32" ? "python" : "python3");

export function sessionWorkspace(session) {
  const ws = path.join(WORKSPACES, session.replace(/[^a-zA-Z0-9_-]/g, "_"));
  fs.mkdirSync(ws, { recursive: true });
  return ws;
}

function bwrapAvailable() {
  try {
    fs.accessSync(BWRAP, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export const SANDBOX_MODE = bwrapAvailable() ? "bwrap" : "workspace-only";

/**
 * Run one tool job as an isolated python subprocess (bwrap-wrapped when the binary is
 * available and namespaces are permitted; otherwise a plain subprocess confined to the
 * session workspace -- this container blocks user namespaces entirely).
 * The worker writes result.json into the workspace; we parse and return it.
 */
let _bwrapWorks = null;                    // null = untested, true/false = tested

export function runTool(session, tool, params, onProgress, signal) {
  signal?.throwIfAborted();
  const ws = sessionWorkspace(session);
  // Unique job file per invocation: concurrent agents on one session must not
  // overwrite each other's job/result files.
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const jobPath = path.join(ws, `job-${id}.json`);
  const resultPath = path.join(ws, `result-${id}.json`);
  const cancelPath = path.join(ws, `cancel-${id}`);
  fs.writeFileSync(jobPath, JSON.stringify({ tool, session, workspace: ws, params, resultPath, cancelPath }));

  const attempt = (useBwrap) => new Promise((resolve, reject) => {
    const args = useBwrap
      ? [
          BWRAP,
          "--ro-bind", "/", "/",
          "--bind", `${ws}`, "/ws",
          "--dev-bind", "/dev", "/dev",
          "--proc", "/proc",
          "--tmpfs", "/tmp",
          "--tmpfs", "/run",
          "--die-with-parent",
          "--unshare-net",
          PY, path.join(PYDIR, "worker.py"), `/ws/${path.basename(jobPath)}`,
        ]
      : [PY, path.join(PYDIR, "worker.py"), jobPath];

    const child = spawn(args[0], args.slice(1), {
      cwd: ws,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERPROFILE: process.env.USERPROFILE,
        PYTHONUTF8: "1",
        MPLCONFIGDIR: path.join(ws, ".matplotlib"),
        TORCH_HOME: path.join(ws, ".torch"),
        OMP_NUM_THREADS: "8",
        OPENBLAS_NUM_THREADS: "8",
        PYTHONWARNINGS: "ignore",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let err = "";
    let stdoutBuffer = "";
    let stopping = false, stopTimer = null, failure = null;
    const requestStop = (reason) => {
      if (stopping) return;
      stopping = true; failure = reason;
      // The QE helper sees this same file in WSL and terminates its MPI group.
      fs.writeFileSync(cancelPath, 'cancel');
      stopTimer = setTimeout(() => child.kill('SIGKILL'), 15000);
      stopTimer.unref();
    };
    const onAbort = () => requestStop(Object.assign(new Error('Calculation cancelled by the user.'), {name:'AbortError'}));
    signal?.addEventListener('abort', onAbort, {once:true});
    if (signal?.aborted) onAbort();
    child.stdout.on("data", d => {
      stdoutBuffer += d.toString();
      let end;
      while ((end = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, end); stdoutBuffer = stdoutBuffer.slice(end + 1);
        try { const event = JSON.parse(line); if (event.progress) onProgress?.(event.progress); } catch {}
      }
    });
    child.stderr.on("data", (d) => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    const timeout = setTimeout(() => {
      requestStop(new Error(`tool ${tool} timed out after 40 min; QE cancellation requested`));
    }, 40 * 60 * 1000);
    child.on("close", (code) => {
      clearTimeout(timeout);
      clearTimeout(stopTimer);
      signal?.removeEventListener('abort', onAbort);
      if (stopping || signal?.aborted) { reject(failure || signal.reason); return; }
      if (code === 0 && fs.existsSync(resultPath)) {
        try {
          const result = JSON.parse(fs.readFileSync(resultPath, "utf8"));
          const files = { ...result.artifacts };
          if (result.structure_path) files.structure = result.structure_path;
          if (result.cif_path) files.cif = result.cif_path;
          result.artifact_urls = {};
          for (const [label, file] of Object.entries(files)) {
            const relative = path.relative(ws, path.resolve(ws, file));
            if (!relative.startsWith("..") && !path.isAbsolute(relative))
              result.artifact_urls[label] = "/artifacts/" + [path.basename(ws), ...relative.split(path.sep)].map(encodeURIComponent).join("/");
          }
          resolve(attachDownloadUrls(path.basename(ws), ws, result));
        }
        catch (e) { reject(new Error(`bad worker result: ${e.message}`)); }
      } else {
        const e = new Error(`worker exit ${code}: ${err.slice(-600) || "no stderr"}`);
        e.sandbox = useBwrap;
        reject(e);
      }
    });
    child.on("error", (e) => { clearTimeout(timeout); clearTimeout(stopTimer); signal?.removeEventListener('abort', onAbort); reject(e); });
  });

  return (async () => {
    if (bwrapAvailable() && _bwrapWorks !== false) {
      try {
        const r = await attempt(true);
        _bwrapWorks = true;
        return r;
      } catch (e) {
        if (!_bwrapWorks && String(e.message).includes("Creating new namespace")) {
          _bwrapWorks = false;         // this host blocks user namespaces entirely
        } else {
          throw e;                     // a real tool failure: surface it
        }
      }
    }
    return attempt(false);
  })();
}

/* ------------------------- pi AgentTool definitions ------------------------- */

const structureSpec = {
  type: "string",
  description:
    "Structure source: a built-in example name (GeSi / Si / Al), a path to " +
    "a structure JSON file, or an inline JSON object " +
    '{"lattice": 3x3, "sites": [{"element":"Si","frac":[0,0,0]}]} ' +
    "(fractional coords are the relaxation start positions)",
};

export function createMaterialTools(session, geometry = {}, settings = {}) {
const execute = async (name, params, onUpdate, signal) => runTool(session, name,
  { ...(name === "relax_structure" ? { ai_steps: settings.ai_steps ?? 100, ai_step_mode: settings.ai_step_mode ?? "fixed" } : {}),
    ...params, ...(geometry.monolayer ? { require_monolayer: true } : {}),
    ...(geometry.vacuum_A && params.vacuum_A === undefined ? { vacuum_A: geometry.vacuum_A } : {}) },
  progress => onUpdate?.({ content: [{ type: "text", text: progress }], details: { progress } }), signal);
return [
  {
    name: "inspect_structure", label: "Inspect expanded crystal and actual layers",
    description: "Read CIF with full symmetry expansion or JSON/POSCAR and count actual atoms and connected periodic layers. MUST use for uploaded structures; never infer monolayer from a long c cell or the asymmetric CIF sites alone.",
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
    label: "Perfumer relax model → Quantum ESPRESSO",
    description:
      "Two-phase relaxation of a crystal (fixed lattice, positions only). Phase 1: " +
      "Perfumer relax model under the configured step count/mode (ai_steps). Phase 2: " +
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
        `Perfumer relax model: ${ai.steps ?? "?"}/${result.ai_steps_requested} steps (${result.ai_step_mode}), ${ai.converged ? "converged" : "NOT converged"}. `;
      text += result.refinement_run
        ? `QE DFT relax: ${rf.steps ?? 0} ionic steps, converged=${result.converged}, final QE fmax=${result.fmax_final_ev_per_A} eV/A. `
        : "QE has not run yet. ";
      text += `Perfumer relax model dE=${result.ai_energy_change_ev} eV; QE dE=${result.qe_energy_change_ev ?? "unavailable"} eV (different references). `;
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
    label: "Perfumer band model",
    description:
      "Perfumer band model: given a crystal structure, predict 12 bands along an automatic " +
      "high-symmetry k path (eV). convention: vb = semiconductor (VBM " +
      "referenced), fermi = metal (E_F referenced). Returns gap/metallicity " +
      "analysis, per-band dispersion, and the full eigenvalue table.",
    parameters: Type.Object({
      structure_spec: Type.String({ description: structureSpec.description }),
      convention: Type.Union([Type.Literal("vb"), Type.Literal("fermi")], {
        description: "vb = semiconductor (VBM referenced), fermi = metal (E_F referenced)",
      }),
      n_kpoints: Type.Optional(Type.Number({
        description: "number of k-points on the auto path, default 60" })),
      use_relaxed: Type.Optional(Type.Boolean({
        description: "Default true: requires successful QE convergence for this exact input. False only for explicitly requested quick unrelaxed ML prediction." })),
      monolayer: Type.Optional(Type.Boolean({ description: "Use an actual prepared single-layer structure." })),
      vacuum_A: Type.Optional(Type.Number()),
    }),
    execute: async (_id, params, _signal, onUpdate) => {
      const result = await execute("predict_band_structure", { use_relaxed: true, ...params }, onUpdate, _signal);
      const a = result.analysis;
      const text = 'Perfumer band model: ' +
        (result.convention === "vb"
          ? `Predicted gap ${a.band_gap_ev} eV (metallic=${a.is_metallic_by_prediction}).`
          : `${a.n_bands_crossing_fermi} bands cross E_F (metallic=${a.is_metallic_by_prediction}).`) +
        ` Most dispersive band: #${a.most_dispersive_band} ` +
        `(span ${a.band_dispersion_ev[a.most_dispersive_band]} eV). ` +
        `Geometry: ${result.geometry_source}; ${result.band_engine}. ` +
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

/**
 * pi-agent-core's built-in workspace tools (bash / read / write / edit), adapted
 * from the harness tool signature (toolContext, invocation, chord Context) to the
 * plain-Agent tool signature (signal, onUpdate). They run inside the SESSION
 * WORKSPACE so the agent can inspect uploaded files, run small scripts, etc.
 *
 * NOTE production hardening: this container cannot sandbox (no user namespaces,
 * bwrap falls back to plain execution), so bash runs unsandboxed as this process.
 * On a sandbox-capable host, pass a `commandPrefix` wrapping commands in bwrap.
 */
export function workspaceTools(session) {
  const ws = sessionWorkspace(session);
  const env = new NodeExecutionEnv({
    cwd: ws,
    shellPath: process.env.PERFUMER_SHELL,
    shellEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP, TMP: process.env.TMP, PYTHONUTF8: "1", LANG: "C.UTF-8" },
  });
  const toolContext = { env };
  const adapt = t => ({
    ...t,
    async execute(id, params, signal, onUpdate) {
      const ctx = signal ? withAbortSignal(signal, TODO_CONTEXT) : TODO_CONTEXT;
      return t.execute(id, params, onUpdate || (() => {}), toolContext, undefined, ctx);
    },
  });
  return [createBashTool(), createReadTool(), createWriteTool(), createEditTool()]
    .map(adapt);
}
