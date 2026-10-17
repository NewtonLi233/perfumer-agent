import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// NSIS 3.0's compiler cannot open every long source path in a deep checkout.
// A junction shortens only the compiler's input path; packaged paths are unchanged.
export function shortSource(directory) {
  const target = path.resolve(directory);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pns-'));
  const link = path.join(root, 'app');
  fs.symlinkSync(target, link, 'junction');
  return {
    path: link,
    close() {
      if (!fs.lstatSync(link).isSymbolicLink() || path.resolve(fs.readlinkSync(link)) !== target) {
        throw Error('Refusing to remove an unexpected build junction: ' + link);
      }
      fs.unlinkSync(link); // Unlink the junction itself, never traverse its target.
      fs.rmdirSync(root); // Non-recursive: refuse to remove an unexpectedly nonempty directory.
    },
  };
}
