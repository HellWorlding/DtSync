// Run from repository root: node apps/web/tests/doc-geometry.check.mjs
// Pure arithmetic of the document view: zoom steps and pointer-to-document mapping.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const dir = await mkdtemp(join(tmpdir(), 'dtsync-geometry-'));
try {
  const output = join(dir, 'geometry.mjs');
  await build({ entryPoints: ['apps/web/src/docs/geometry.ts'], bundle: true, platform: 'node', format: 'esm', outfile: output, logLevel: 'silent' });
  const { DEFAULT_ZOOM, ZOOM_STEPS, pageSize, stepZoom, toDocumentPoint } = await import(pathToFileURL(output));

  // Zoom moves one step at a time and stops at both ends.
  assert.deepEqual([...ZOOM_STEPS], [75, 100, 125, 150, 200]);
  assert.equal(DEFAULT_ZOOM, 100);
  assert.equal(stepZoom(100, 1), 125);
  assert.equal(stepZoom(125, 1), 150);
  assert.equal(stepZoom(200, 1), 200);
  assert.equal(stepZoom(100, -1), 75);
  assert.equal(stepZoom(75, -1), 75);
  assert.equal(stepZoom(110, 1), 100);

  // The same spot on the page maps to the same stored point at every zoom and scroll position.
  const rect = { left: 40, top: 300 };
  assert.deepEqual(toDocumentPoint(140, 420, rect, 0, 0, 1), [100, 120]);
  for (const scale of ZOOM_STEPS.map(step => step / 100)) {
    // A page point (100, 120) is drawn at (100 * scale, 120 * scale) inside the scrolled surface.
    for (const [scrollLeft, scrollTop] of [[0, 0], [30, 0], [0, 75], [64, 210]]) {
      const clientX = rect.left + 100 * scale - scrollLeft;
      const clientY = rect.top + 120 * scale - scrollTop;
      assert.deepEqual(toDocumentPoint(clientX, clientY, rect, scrollLeft, scrollTop, scale), [100, 120], `scale ${scale}`);
    }
  }
  // Stored with one decimal, and a broken scale never divides by zero.
  assert.deepEqual(toDocumentPoint(41.26, 300.04, rect, 0, 0, 1), [1.3, 0]);
  assert.deepEqual(toDocumentPoint(140, 420, rect, 0, 0, 0), [100, 120]);
  assert.deepEqual(toDocumentPoint(190, 480, rect, 0, 0, 1.5), [100, 120]);

  // The unscaled page is sized so that, once scaled, it still covers the visible surface.
  assert.deepEqual(pageSize(300, 200, 900, 480, 1), { width: 900, height: 480 });
  assert.deepEqual(pageSize(300, 200, 900, 480, 1.5), { width: 600, height: 480 });
  assert.deepEqual(pageSize(300, 200, 900, 480, 0.75), { width: 1200, height: 480 });
  assert.deepEqual(pageSize(2000, 3000, 900, 480, 2), { width: 2000, height: 3000 });
  assert.ok(pageSize(0, 0, 901, 480, 1.5).width * 1.5 >= 901);

  console.log('PASS: zoom steps are bounded and pointer positions map to the same stored point at every zoom and scroll offset');
} finally {
  await rm(dir, { recursive: true, force: true });
}
