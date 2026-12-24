// View geometry of the document editor. Zoom is a setting of one device; what is
// stored and shared is always in unscaled document pixels.
export const ZOOM_STEPS = [75, 100, 125, 150, 200] as const;
export const DEFAULT_ZOOM = 100;

export function stepZoom(current: number, direction: 1 | -1): number {
  const index = ZOOM_STEPS.indexOf(current as typeof ZOOM_STEPS[number]);
  // An unknown value snaps back to the default rather than drifting.
  if (index < 0) return DEFAULT_ZOOM;
  return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, index + direction))];
}

// Where a pointer at client coordinates lies in the document. `rect` is the
// scrolling surface's box; `scale` is zoom / 100.
export function toDocumentPoint(clientX: number, clientY: number, rect: { left: number; top: number },
  scrollLeft: number, scrollTop: number, scale: number): [number, number] {
  const factor = scale > 0 ? scale : 1;
  return [
    Math.round((clientX - rect.left + scrollLeft) / factor * 10) / 10,
    Math.round((clientY - rect.top + scrollTop) / factor * 10) / 10,
  ];
}

// The unscaled page must be at least this large for the scaled page to fill the surface.
export function pageSize(contentWidth: number, contentHeight: number, surfaceWidth: number, minHeight: number, scale: number) {
  const factor = scale > 0 ? scale : 1;
  return { width: Math.max(contentWidth, Math.ceil(surfaceWidth / factor)), height: Math.max(contentHeight, minHeight) };
}
