import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareInstallerInclude } from './prepare-installer.mjs';
import { shortSource } from './short-source.mjs';

// NSIS's 7-Zip decoder cannot read the newer automatic ARM64 filter.
// Pin BCJ so every bundled file, including Python's ARM helpers, extracts.
const source = shortSource(fileURLToPath(new URL('../dist/win-unpacked', import.meta.url)));
try {
const result = spawnSync(process.execPath, [
  fileURLToPath(new URL('../node_modules/electron-builder/cli.js', import.meta.url)),
  '--win', 'nsis', '--x64', '--publish', 'never',
  '--config.nsis.include='+prepareInstallerInclude(source.path),
], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: { ...process.env, ELECTRON_BUILDER_7Z_FILTER: 'BCJ', ELECTRON_BUILDER_COMPRESSION_LEVEL: '3' },
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
} finally {
  source.close();
}
