// Canvas context: feeds live run state + config + callbacks to nodes WITHOUT
// rebuilding the ReactFlow `nodes` array. Rebuilding nodes on every token/selection
// change replaces node identities mid-interaction and sticks the node to the cursor.
// The nodes array now changes only structurally (add / delete / drag).
import { createContext, useContext } from "react";
import type { Agent, RunState } from "../types";

export interface FrameControls {
  view: "overview" | "workflow";
  setView: (v: "overview" | "workflow") => void;
  onClose: () => void; // ✕ — closes a finished team, or cancels an active one (with confirm)
  canClose: boolean; // whether to show the ✕ at all
  canCancel: boolean; // true when the run is still active → closing means cancelling
  onPause: () => void; // ⏸ — interrupt the in-flight agent + halt scheduling (status running)
  onResume: () => void; // ▶ — resume a paused run (re-runs the interrupted task)
}

// Controls rendered inside the STATIC Team Frame header (a saved team dropped on the canvas,
// before any run exists). Distinct from `frame`, which is the run-driven Team Frame.
export interface StaticFrameControls {
  teamName: string;
  onDispatch: () => void; // 「派任务」 → open the composer preset with these members
  onDismiss: () => void; // ✕ → remove the static frame (agents stay on canvas)
}

export interface CanvasCtx {
  agentsById: Map<string, Agent>;
  rolesById: Map<string, string>; // agentId → assigned team role, while a run is on the canvas
  runStates: Record<string, RunState>;
  onOpenAdvanced: (id: string) => void;
  onRemoveFromCanvas: (id: string) => void; // ✕ on a node → pull it off the canvas (stays in roster)
  selectionCount: number; // popup shows only when exactly one node is selected
  frame: FrameControls | null; // controls rendered inside the run-driven Team Frame header
  staticFrame: StaticFrameControls | null; // controls for the static (pre-run) Team Frame
  onOpenTeamChat?: (teamId: string) => void; // persistent team frame → open that team's Group Chat
}

const Ctx = createContext<CanvasCtx | null>(null);

export const CanvasProvider = Ctx.Provider;

export function useCanvas(): CanvasCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useCanvas must be used within CanvasProvider");
  return ctx;
}

export const IDLE_RUN: RunState = { status: "idle", stream: "" };
