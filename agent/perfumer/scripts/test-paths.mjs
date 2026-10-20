import os from 'node:os';
import path from 'node:path';
/** Test evidence must never default to a shared installation or delivery folder. */
export const testOutputRoot=path.resolve(process.env.PERFUMER_REPAIR_TEST_ROOT||path.join(os.tmpdir(),'perfumer-validation'));
