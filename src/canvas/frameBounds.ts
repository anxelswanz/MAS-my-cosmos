// Shared frame-bounds geometry. A "frame" wraps a set of on-canvas rectangles (agent
// circles, task cards) in one container whose header sits above the content. Used by both
// the run-driven Team Frame (useWorkflowLayer) and the static Team Frame you get when you
// drop a saved Team onto the canvas (StaticTeamFrameNode).
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const AGENT_W = 88; // approx circle + label footprint
export const AGENT_H = 96;
export const FRAME_PAD = 24;
export const FRAME_HEADER = 60;

/** Wrap the given rects with padding and room for the header above them. */
export function boundsOf(rects: Rect[], fallback: Bounds): Bounds {
  if (rects.length === 0) return fallback;
  const minX = Math.min(...rects.map((r) => r.x));
  const minY = Math.min(...rects.map((r) => r.y));
  const maxX = Math.max(...rects.map((r) => r.x + r.w));
  const maxY = Math.max(...rects.map((r) => r.y + r.h));
  return {
    x: minX - FRAME_PAD,
    y: minY - FRAME_HEADER - FRAME_PAD,
    width: maxX - minX + FRAME_PAD * 2,
    height: maxY - minY + FRAME_HEADER + FRAME_PAD * 2,
  };
}

/** Convenience: bounds around a set of agent positions. */
export function agentBounds(positions: { x: number; y: number }[], fallback: Bounds): Bounds {
  return boundsOf(
    positions.map((p) => ({ x: p.x, y: p.y, w: AGENT_W, h: AGENT_H })),
    fallback,
  );
}
