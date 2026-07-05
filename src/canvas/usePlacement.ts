// Canvas placement store. The roster (all agents) is separate from the canvas: an agent is
// only shown on the canvas when it has been "placed" (dragged out of the Managed Agents
// panel). This hook owns which agents are placed and where, persisted to localStorage so a
// laid-out canvas survives a restart. Roster membership lives in the Rust agent store; this
// is purely the canvas working-set (deleting a node here never deletes the agent).
import { useCallback, useState } from "react";

export interface Pos {
  x: number;
  y: number;
}

const KEY = "mycosmos-canvas-placement";

type Placement = Record<string, Pos>;

function load(): Placement {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Placement) : {};
  } catch {
    return {};
  }
}

function persist(p: Placement): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* storage full / unavailable — placement just won't persist */
  }
}

export function usePlacement() {
  const [placement, setPlacement] = useState<Placement>(load);

  const update = useCallback((fn: (prev: Placement) => Placement) => {
    setPlacement((prev) => {
      const next = fn(prev);
      persist(next);
      return next;
    });
  }, []);

  const place = useCallback(
    (agentId: string, pos: Pos) => update((prev) => ({ ...prev, [agentId]: pos })),
    [update],
  );

  const move = useCallback(
    (agentId: string, pos: Pos) =>
      update((prev) => (prev[agentId] ? { ...prev, [agentId]: pos } : prev)),
    [update],
  );

  const unplace = useCallback(
    (agentId: string) =>
      update((prev) => {
        if (!prev[agentId]) return prev;
        const next = { ...prev };
        delete next[agentId];
        return next;
      }),
    [update],
  );

  const isPlaced = useCallback((agentId: string) => agentId in placement, [placement]);
  const posOf = useCallback((agentId: string): Pos | undefined => placement[agentId], [placement]);

  return { placement, place, move, unplace, isPlaced, posOf };
}
