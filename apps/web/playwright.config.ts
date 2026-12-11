import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:5173';
export default defineConfig({
  testDir: './tests',
  use: { baseURL },
  webServer: {
    command: 'npm run dev',
    url: baseURL,
    env: {
      VITE_SUPABASE_URL: 'http://127.0.0.1:54321',
      VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_offline_test',
    },
  },
});
