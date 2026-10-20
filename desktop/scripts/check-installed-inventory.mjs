import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const root = process.argv[2];
const output = process.argv[3];
if (!root || !path.isAbsolute(root)) throw new Error('Pass the absolute installed resources/perfumer directory.');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'PACKAGED-FILES.json'), 'utf8'));
const missing = [], changed = [];
let verified = 0;
for (const entry of manifest.files) {
  const file = path.resolve(root, entry.path);
  const relative = path.relative(root, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid inventory path.');
  if (!fs.existsSync(file)) { missing.push(entry.path); continue; }
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (fs.statSync(file).size !== entry.size || hash.digest('hex') !== entry.sha256) changed.push(entry.path);
  else verified++;
}
const result = { success: missing.length === 0 && changed.length === 0, version: manifest.version, expected: manifest.files.length, verified, missing, changed };
if (output) fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.success ? 0 : 1;
