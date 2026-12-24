import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

// Runs the real app against the local Supabase stack started by `supabase start`.
// Keys are read from the CLI at run time and never written to disk. The local
// stack's keys are the public demo keys shared by every local Supabase.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let status: Record<string, string>;
try {
  status = JSON.parse(execFileSync('supabase', ['status', '-o', 'json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
} catch {
  throw new Error('Could not read the local Supabase status. Start Docker and run `supabase start` first.');
}
const api = status.API_URL;
const publishable = status.PUBLISHABLE_KEY ?? status.ANON_KEY;
const admin = status.SERVICE_ROLE_KEY ?? status.SECRET_KEY;
if (!api || !publishable || !admin) throw new Error('Local Supabase is not running. Run `supabase start` first.');
if (!['127.0.0.1', 'localhost'].includes(new URL(api).hostname)) throw new Error('Refusing to run end-to-end tests against a non-local Supabase.');
process.env.DTSYNC_E2E_API = api;
process.env.DTSYNC_E2E_ADMIN_KEY = admin;
process.env.DTSYNC_E2E_PUBLISHABLE = publishable;

const baseURL = 'http://127.0.0.1:58642';
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  workers: 1,
  use: { baseURL },
  webServer: {
    command: 'vite --host 127.0.0.1 --port 58642 --strictPort',
    url: baseURL,
    env: { DTSYNC_TEST: '1', VITE_SUPABASE_URL: api, VITE_SUPABASE_PUBLISHABLE_KEY: publishable },
  },
});
