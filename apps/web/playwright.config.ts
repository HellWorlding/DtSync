import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:58641';
export default defineConfig({
  testDir: './tests',
  use: { baseURL },
  webServer: {
    command: 'npm run dev',
    url: baseURL,
    env: {
      DTSYNC_TEST: '1',
      VITE_SUPABASE_URL: 'http://127.0.0.1:56321',
      VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_offline_test',
    },
  },
});
