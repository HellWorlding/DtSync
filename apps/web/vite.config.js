import { defineConfig } from 'vite';

export default defineConfig({
  // Tests supply synthetic values and must not load local environment files.
  envDir: process.env.DTSYNC_TEST === '1' ? false : undefined,
});
