// Persisted manual order for the Managed Agents roster. The Rust store returns agents sorted
// by id; this lets the user drag cards into their own order, remembered across restarts.
// Agents not yet in the saved order fall to the end (by id) so new agents always appear.
import { useCallback, useState } from "react";
import type { Agent } from "../types";

const KEY = "mycosmos-roster-order";

function load(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

function persist(order: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(order));
  } catch {
    /* storage unavailable — order just won't persist */
  }
}

export function useRosterOrder() {
  const [order, setOrder] = useState<string[]>(load);

  // Return agents in the saved order; unknown ids (new agents) sort after, by id.
  const ordered = useCallback(
    (agents: Agent[]): Agent[] => {
      const pos = new Map(order.map((id, i) => [id, i]));
      return [...agents].sort((a, b) => {
        const ia = pos.get(a.id) ?? Infinity;
        const ib = pos.get(b.id) ?? Infinity;
        return ia !== ib ? ia - ib : a.id.localeCompare(b.id);
      });
    },
    [order],
  );

  // Move `draggedId` to just before/after `targetId` within the current display order.
  const reorder = useCallback((currentIds: string[], draggedId: string, targetId: string, before: boolean) => {
    if (draggedId === targetId) return;
    const ids = currentIds.filter((id) => id !== draggedId);
    const at = ids.indexOf(targetId);
    if (at < 0) return;
    ids.splice(before ? at : at + 1, 0, draggedId);
    setOrder(ids);
    persist(ids);
  }, []);

  return { ordered, reorder };
}
