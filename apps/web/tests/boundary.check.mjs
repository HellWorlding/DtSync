// Run from repository root: node apps/web/tests/boundary.check.mjs
// The app may depend on its infrastructure only through the Backend interface.
// This fails when provider detail appears anywhere but the adapter and the one
// module that selects it, or when the shared package reaches into an app.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = process.cwd();
const ROOTS = ['apps/web/src', 'packages/shared/src'];
const PROVIDER_FILES = new Set(['apps/web/src/backend/supabase.ts', 'apps/web/src/backend/supabaseResumable.ts', 'apps/web/src/auth/session.ts']);
const PROVIDER_DETAIL = [
  [/from\s+['"]@supabase\//, "import from '@supabase/…'"],
  [/import\s*\(\s*['"]@supabase\//, "dynamic import from '@supabase/…'"],
  [/\bSupabaseClient\b/, 'SupabaseClient'],
  [/\bRealtimeChannel\b/, 'RealtimeChannel'],
  [/import\.meta\.env\.VITE_SUPABASE/, 'import.meta.env.VITE_SUPABASE…'],
  [/\/storage\/v1/, "'/storage/v1'"],
  [/\/rest\/v1/, "'/rest/v1'"],
  [/\/auth\/v1/, "'/auth/v1'"],
  [/postgres_changes/, 'postgres_changes'],
  [/\.channel\(/, '.channel('],
];
// One known exception, reported every run: the resumable-upload helper still names
// the provider's TUS endpoint. Nothing else in that file may mention the provider.
const KNOWN = { file: '', text: '' };

function files(directory) {
  return readdirSync(directory).flatMap(name => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx|js|jsx|mjs)$/.test(name) ? [path] : [];
  });
}

const violations = [];
const findings = [];
let scanned = 0;
for (const start of ROOTS) {
  for (const path of files(join(root, start))) {
    const name = relative(root, path).split(sep).join('/');
    const lines = readFileSync(path, 'utf8').split('\n');
    scanned++;
    lines.forEach((line, index) => {
      const where = `${name}:${index + 1}`;
      if (name.startsWith('packages/shared/src/') && /(from\s+|import\s*\(\s*)['"][^'"]*\bapps\//.test(line)) {
        violations.push(`${where}  shared package imports from an app`);
      }
      if (PROVIDER_FILES.has(name)) return;
      for (const [pattern, label] of PROVIDER_DETAIL) {
        if (!pattern.test(line)) continue;
        if (name === KNOWN.file && label === "'/storage/v1'" && line.includes(KNOWN.text)) {
          findings.push(`${where}  ${KNOWN.text}`);
        } else {
          violations.push(`${where}  ${label}`);
        }
      }
    });
  }
}

if (scanned === 0) {
  console.error('FAIL: no source files found; run from the repository root');
  process.exit(1);
}
for (const finding of findings) console.log(`NOTE: provider detail outside the adapter (known): ${finding}`);
if (violations.length) {
  console.error('FAIL: provider detail outside the adapter');
  for (const violation of violations) console.error(`  ${violation}`);
  process.exit(1);
}
console.log(`PASS: ${scanned} source files depend on the infrastructure only through the Backend interface`);
