// Collaboration links between agent circles on the canvas. Drawing an edge from one agent to
// another declares "these two collaborate on the same task": when you @mention several connected
// agents from an empty canvas, they share ONE task instead of each getting their own (Doc: 画布
// 上 @ 多个做同一任务需先建立边). Purely a canvas working-set, persisted to localStorage — it does
// NOT touch the roster or any run. Links are undirected; we store a normalized "a|b" key so the
// same pair can't be added twice regardless of drag direction.
import { useCallback, useMemo, useState } from "react";

const KEY = "mycosmos-canvas-collab-links";

/** Order-independent key for an unordered pair. */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function load(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    const arr = raw ? (JSON.parse(raw) as string[]) : [];
    return Array.isArray(arr) ? arr.filter((k) => k.includes("|")) : [];
  } catch {
    return [];
  }
}

function persist(keys: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(keys));
  } catch {
    /* storage unavailable — links just won't persist */
  }
}

export function useCollabLinks() {
  const [keys, setKeys] = useState<string[]>(load);

  const update = useCallback((fn: (prev: string[]) => string[]) => {
    setKeys((prev) => {
      const next = fn(prev);
      persist(next);
      return next;
    });
  }, []);

  const link = useCallback(
    (a: string, b: string) => {
      if (a === b) return;
      const k = pairKey(a, b);
      update((prev) => (prev.includes(k) ? prev : [...prev, k]));
    },
    [update],
  );

  const unlink = useCallback(
    (a: string, b: string) => {
      const k = pairKey(a, b);
      update((prev) => prev.filter((x) => x !== k));
    },
    [update],
  );

  // Drop every link touching an agent (used when it's removed from the canvas / deleted).
  const clearFor = useCallback(
    (agentId: string) =>
      update((prev) => prev.filter((k) => !k.split("|").includes(agentId))),
    [update],
  );

  // The links as [a, b] pairs — both for rendering React Flow edges and for the bootstrap payload.
  const pairs = useMemo<[string, string][]>(
    () => keys.map((k) => k.split("|") as [string, string]),
    [keys],
  );

  const has = useCallback((a: string, b: string) => keys.includes(pairKey(a, b)), [keys]);

  return { pairs, link, unlink, clearFor, has };
}
