import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, DATA_ROOT } from './paths.mjs';

// Optional material-only configuration; never mix it with LLM credentials.
const configPath = path.resolve(process.env.PERFUMER_MATERIAL_CONFIG || path.join(PROJECT_ROOT, 'material-assets.json'));
export const materialConfig = fs.existsSync(configPath)
  ? JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')) : {};
if (process.env.PERFUMER_MATERIAL_CONFIG && !fs.existsSync(configPath)) {
  throw new Error(`Material asset configuration does not exist: ${configPath}`);
}
const mapping = {
  PERFUMER_BAND_CHECKPOINT: ['band_checkpoint', 'models/pooled_point_lr1e4_final.pt'],
  PERFUMER_BAND8_ROOT: ['band8_root', 'band8-prediction'],
  PERFUMER_BAND_PACKAGE_ROOT: ['band_package_root', 'band_package'],
  PERFUMER_MACE_MODEL: ['mace_model', 'band_package/models/mace_model.model'],
  PERFUMER_MACE_NORM: ['mace_norm', 'band_package/models/mace_norm.npz'],
  PERFUMER_RELAX_MODEL: ['relax_model', 'relax_package/models/relax_model.model'],
};
export function materialEnvironment() {
  return {PERFUMER_MATERIAL_LIBRARY_DIR: process.env.PERFUMER_MATERIAL_LIBRARY_DIR || path.join(DATA_ROOT, 'material-library'),
    ...Object.fromEntries(Object.entries(mapping).map(([env, [key, fallback]]) => {
    const value = process.env[env] || materialConfig[key];
    return [env, value ? path.resolve(path.dirname(configPath), value) : path.join(PROJECT_ROOT, fallback)];
  }))};
}
