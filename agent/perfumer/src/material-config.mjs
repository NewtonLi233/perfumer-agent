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
  PERFUMER_BAND_PACKAGE_ROOT: ['band_package_root', 'band_package'],
  PERFUMER_RELAX_MODEL: ['relax_model', 'models/Perfumer-relax-model.model'],
};
export function materialEnvironment() {
  return {...(process.env.PERFUMER_BAND_RELEASE ? {PERFUMER_BAND_RELEASE:process.env.PERFUMER_BAND_RELEASE} : {}),
    ...(process.env.PERFUMER_RELAX_RELEASE ? {PERFUMER_RELAX_RELEASE:process.env.PERFUMER_RELAX_RELEASE} : {}),
    PERFUMER_MATERIAL_LIBRARY_DIR: process.env.PERFUMER_MATERIAL_LIBRARY_DIR || path.join(DATA_ROOT, 'material-library'),
    ...Object.fromEntries(Object.entries(mapping).map(([env, [key, fallback]]) => {
    const value = process.env[env] || materialConfig[key];
    let resolved=value ? path.resolve(path.dirname(configPath), value) : path.join(PROJECT_ROOT, fallback);
    return [env,resolved];
  }))};
}

export function bandModelIdentity() {
  const release=JSON.parse(process.env.PERFUMER_BAND_RELEASE||'{}');
  const version=/^\d+\.\d+\.\d+$/.test(release.version)?release.version:'3.0.0';
  const display=version.endsWith('.0')?version.slice(0,-2):version;
  return {label:'Perfumer-band model',version,compatibility:'perfumer-band-hermitian-fixed-rank-v3',
    sha256:release.checkpoint_sha256||'3711b9c95a1a26425831d71c55c4fd650be15509dd8e124ece46079addbfba3e'};
}
