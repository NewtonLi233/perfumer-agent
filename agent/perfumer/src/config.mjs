import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModelName } from './model-runtime.mjs';
import { DATA_ROOT } from './paths.mjs';
import {DEFAULT_CONTEXT_LENGTH,DEFAULT_MAX_OUTPUT_TOKENS,contextSettings} from './llm-context.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_PATH = path.join(DATA_ROOT, "config.json");

/* Local Ollama endpoint; only the Perfumer server connects to it. */
export const BUILTIN = {
  base_url: "http://127.0.0.1:8262/v1",
  api_key: "local-no-key",
  model: "perfumer-qwen3.8:27b-q4",
  label: "Qwen3.8-27B Q4_K_M (local)",
};

export const DEFAULT_CONFIG = {
  builtin: true,
  provider: 'custom',
  base_url: "https://api.openai.com/v1",
  api_key: "",
  model: "gpt-4o-mini",
  temperature: 0.3,
  ai_steps: 100,
  ai_step_mode: "fixed",
  context_length: DEFAULT_CONTEXT_LENGTH,
  context_mode: 'auto',
  max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
  auto_compact: true,
  memory_enabled: true,
  stream_usage: true,
  max_tokens_field: 'max_tokens',
  ui_language: 'zh',
  band_smoothing: true,
  web_search_enabled: false,
  web_fetch_enabled: false,
  google_search_api_key: '',
  google_search_model: 'gemini-3.8-flash',
  materials_project_enabled: false,
  materials_project_api_key: '',
};

/** Effective config: when builtin is on, the endpoint fields resolve to BUILTIN. */
export function loadConfig() {
  const cfg = loadConfigRaw();
  if (cfg.builtin) {
    cfg.base_url = BUILTIN.base_url;
    cfg.api_key = BUILTIN.api_key;
    cfg.model = builtinModelName(cfg.context_length);
  }
  else {
    const context=contextSettings(cfg);
    cfg.context_length=context.effective_context_length;
    cfg.max_output_tokens=context.max_output_tokens;
  }
  return cfg;
}

/** Raw saved state (for the settings UI: show what the user actually chose). */
export function loadConfigRaw() {
  const cfg = { ...DEFAULT_CONFIG };
  try {
    const saved=JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    Object.assign(cfg,saved);
    // Migrate only the untouched old connection placeholder. Configured services
    // and explicit budgets remain manual choices until the user selects Auto.
    const untouchedLegacy=saved.context_mode===undefined&&saved.context_length===16384&&saved.builtin===false&&
      (!saved.provider||saved.provider==='custom')&&(!saved.api_key||saved.api_key.trim()==='')&&
      (!saved.model||saved.model.trim()===''||saved.model==='REPLACE_WITH_YOUR_INSTALLED_TOOL_CALLING_MODEL')&&
      (!saved.base_url||saved.base_url.trim()===''||saved.base_url==='http://127.0.0.1:11434/v1');
    if(untouchedLegacy){cfg.context_length=DEFAULT_CONTEXT_LENGTH;cfg.context_mode='auto';}
    else if(saved.context_mode===undefined&&saved.context_length!==undefined)cfg.context_mode='manual';
  } catch {}
  // Desktop only connects to explicitly configured services. A legacy builtin
  // profile must not contact or reconfigure the source launcher's shared Ollama.
  if(process.env.PERFUMER_DESKTOP==='1'&&cfg.builtin){
    cfg.builtin=false;cfg.provider='custom';cfg.base_url='';cfg.model='';cfg.api_key='';
  }
  return cfg;
}

export function saveConfig(cfg) {
  fs.mkdirSync(DATA_ROOT, {recursive:true});
  const keep = { ...cfg };
  if (keep.builtin) {
    // don't persist the resolved builtin values over the user's custom fields
    delete keep.base_url;
    delete keep.api_key;
    delete keep.model;
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...loadConfigRaw(), ...keep }, null, 2));
}

/** Is the local base model installed and its service reachable? */
export async function builtinAvailable() {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 2000);
    const r = await fetch(BUILTIN.base_url.replace(/\/v1$/, "") + "/v1/models",
      { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return false;
    const models = await r.json();
    return (models.data || []).some(model => model.id === BUILTIN.model);
  } catch {
    return false;
  }
}
