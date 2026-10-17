import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// All user-owned conversations and files can move independently of app/runtime.
export const PROJECT_ROOT = path.resolve(APP_ROOT, '..', '..');
export const DATA_ROOT = process.env.PERFUMER_DATA_DIR ? path.resolve(process.env.PERFUMER_DATA_DIR) : path.join(PROJECT_ROOT, 'data');
export const SESSIONS_ROOT = path.join(DATA_ROOT, 'sessions');
export const WORKSPACES_ROOT = path.join(DATA_ROOT, 'workspaces');
