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
  PERFUMER_BAND_CHECKPOINT: ['band_checkpoint', 'models/Perfumer-band-model.pt'],
  PERFUMER_BAND8_ROOT: ['band8_root', 'band8-prediction'],
  PERFUMER_BAND_PACKAGE_ROOT: ['band_package_root', 'band_package'],
  PERFUMER_MACE_MODEL: ['mace_model', 'band_package/models/mace_model.model'],
  PERFUMER_BAND_FEATURE_MODEL: ['band_feature_model', 'models/Perfumer-relax-model.model'],
  PERFUMER_MACE_NORM: ['mace_norm', 'band_package/models/mace_norm.npz'],
  PERFUMER_RELAX_MODEL: ['relax_model', 'relax_package/models/relax_model.model'],
};
export function materialEnvironment() {
  return {...(process.env.PERFUMER_BAND_RELEASE ? {PERFUMER_BAND_RELEASE:process.env.PERFUMER_BAND_RELEASE} : {}),
    ...(process.env.PERFUMER_RELAX_RELEASE ? {PERFUMER_RELAX_RELEASE:process.env.PERFUMER_RELAX_RELEASE} : {}),
    PERFUMER_MATERIAL_LIBRARY_DIR: process.env.PERFUMER_MATERIAL_LIBRARY_DIR || path.join(DATA_ROOT, 'material-library'),
    ...Object.fromEntries(Object.entries(mapping).map(([env, [key, fallback]]) => {
    const value = process.env[env] || materialConfig[key] || (env==='PERFUMER_BAND_FEATURE_MODEL' ? process.env.PERFUMER_MACE_MODEL || materialConfig.mace_model : undefined);
    let resolved=value ? path.resolve(path.dirname(configPath), value) : path.join(PROJECT_ROOT, fallback);
    if(env==='PERFUMER_BAND_CHECKPOINT'&&!value&&!fs.existsSync(resolved)){
      const legacy=path.join(PROJECT_ROOT,'models','pooled_point_lr1e4_final.pt');if(fs.existsSync(legacy))resolved=legacy;
    }
    return [env,resolved];
  }))};
}

export function bandModelIdentity() {
  const release=JSON.parse(process.env.PERFUMER_BAND_RELEASE||'{}');
  const version=/^\d+\.\d+\.\d+$/.test(release.version)?release.version:'1.0.0';
  const display=version.endsWith('.0')?version.slice(0,-2):version;
  return {label:'Perfumer-band model v'+display,version,compatibility:'perfumer-band-split-point-v1',
    sha256:release.checkpoint_sha256||'46547ea61b910038a5d11e87d60b7695c495542a29b796dc4d4131070afd7101'};
}
