import { defineConfig } from 'vite';

// The page may load code only from itself and talk only to its own backend.
// An injected script or a compromised dependency then cannot fetch more code or
// send the session and decrypted content elsewhere. `frame-ancestors` cannot be
// set from a meta tag; hosting must send it as a response header.
function contentSecurityPolicy() {
  let backend = '';
  return {
    name: 'dtsync-content-security-policy',
    configResolved(config) {
      backend = config.env.VITE_SUPABASE_URL ?? process.env.VITE_SUPABASE_URL ?? '';
    },
    transformIndexHtml() {
      const connect = ["'self'"];
      try {
        const { origin } = new URL(backend);
        connect.push(origin, origin.replace(/^http/, 'ws'));
      } catch {
        // No backend configured: the page only shows the setup notice.
      }
      const policy = [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        `connect-src ${connect.join(' ')}`,
        // The decrypted PDF is opened from a blob URL in the browser's own viewer.
        "frame-src 'self' blob:",
        "object-src 'self' blob:",
        "manifest-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
      ].join('; ');
      return [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: policy }, injectTo: 'head-prepend' }];
    },
  };
}

export default defineConfig({
  // Tests supply synthetic values and must not load local environment files.
  envDir: process.env.DTSYNC_TEST === '1' ? false : undefined,
  plugins: [contentSecurityPolicy()],
});
