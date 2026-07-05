import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
} from "@xyflow/react";
import { AgentNode } from "./canvas/AgentNode";
import { ManagedAgentsPanel, AGENT_DND_MIME } from "./canvas/ManagedAgentsPanel";
import { TeamsPanel } from "./canvas/TeamsPanel";
import { HistoryPanel } from "./canvas/HistoryPanel";
import { CanvasProvider } from "./canvas/CanvasContext";
import { CanvasToolbar, type CanvasTool } from "./canvas/CanvasToolbar";
import { TaskInspector } from "./canvas/TaskInspector";
import { TaskNode } from "./canvas/nodes/TaskNode";
import { TeamFrameNode } from "./canvas/nodes/TeamFrameNode";
import { StaticTeamFrameNode } from "./canvas/nodes/StaticTeamFrameNode";
import { TeamGroupFrameNode } from "./canvas/nodes/TeamGroupFrameNode";
import { ProposedAgentNode } from "./canvas/nodes/ProposedAgentNode";
import { usePlacement, type Pos } from "./canvas/usePlacement";
import { useRosterOrder } from "./canvas/useRosterOrder";
import { useCollabLinks } from "./canvas/useCollabLinks";
import { agentBounds } from "./canvas/frameBounds";
import { useWorkflowLayer, type WorkflowView } from "./canvas/useWorkflowLayer";
import { AdvancedConfigModal } from "./config/AdvancedConfigModal";
import { ActivityDock } from "./activity/ActivityDock";
import { GlobalComposer } from "./planning/GlobalComposer";
import { ReviewPanel } from "./planning/ReviewPanel";
import { Logo, Wordmark } from "./lib/Logo";
import {
  deleteAgent,
  deleteTeam,
  hasApiKey,
  listAgents,
  listTeams,
  plannerCredentials,
  saveAgent,
  saveTeam,
  createTeam,
  addTeamMember,
  removeTeamMember,
  setTeamLeader,
  setApiKey,
} from "./lib/api";
import { orchestration, type TeamRun } from "./lib/orchestration";
import { DEFAULT_MODELS, PROVIDERS, needsProvider, type Agent, type RunState, type Team } from "./types";
import { defaultAvatarForBackend } from "./lib/backendLogos";

const STATIC_FRAME_ID = "static:frame";

// Agent node objects carry only an id (dynamic data comes from CanvasContext). Position comes
// from the canvas placement store, not the roster's x/y. Agent nodes ARE deletable now, but
// deleting from the canvas only pulls them back to the armory (unplace) — never deletes the
// agent (doc: canvas delete ≠ roster delete).
function toNode(agent: Agent, pos: Pos, selected = false): Node {
  return { id: agent.id, type: "agent", position: pos, data: {}, deletable: true, selected };
}

// A team dropped on the canvas but not yet dispatched (no run). Its member ids + name.
interface StaticTeam {
  teamId: string;
  name: string;
  memberIds: string[];
}

function Canvas() {
  const nodeTypes = useMemo(
    () => ({
      agent: AgentNode,
      task: TaskNode,
      teamFrame: TeamFrameNode,
      staticTeamFrame: StaticTeamFrameNode,
      teamGroupFrame: TeamGroupFrameNode,
      proposedAgent: ProposedAgentNode,
    }),
    [],
  );
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [tool, setTool] = useState<CanvasTool>("select");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [runStates] = useState<Record<string, RunState>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [advancedId, setAdvancedId] = useState<string | null>(null);
  // Team Activity (incl. Chat Room) is a persistent workspace the user may want from the very
  // start — default it open and remember their show/hide choice across sessions.
  const [showDock, setShowDock] = useState(() => {
    try { return localStorage.getItem("mycosmos-dock-open") !== "0"; } catch { return true; }
  });
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerMembers, setComposerMembers] = useState<Agent[] | null>(null);
  // Team Activity dock: which team's Group Chat is focused. Lifted here so the Teams panel's
  // "Group Chat" button can open + focus a team.
  const [chatTeamId, setChatTeamId] = useState<string | null>(null);
  // Box-select → name the team → create it (Doc §C flow 1). `thenPlan` opens Plan a Team after.
  const [teamNaming, setTeamNaming] = useState<{ memberIds: string[]; thenPlan: boolean } | null>(null);
  const [teamNameDraft, setTeamNameDraft] = useState("");
  const [reviewRunId, setReviewRunId] = useState<string | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  // Right sidebars (Managed Agents = the armory / roster; Teams = reusable squads).
  const [managedOpen, setManagedOpen] = useState(false);
  const [teamsOpen, setTeamsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [teams, setTeams] = useState<Team[]>([]);
  // A saved team currently dropped on the canvas (static frame, pre-run).
  const [activeStaticTeam, setActiveStaticTeam] = useState<StaticTeam | null>(null);
  // When dispatching from a static team, carry its persistent id so the new run REUSES it
  // (→ team memory keeps accumulating under the same teamId).
  const dispatchTeamCtx = useRef<{ teamId: string; teamName: string } | null>(null);
  // Frame view (Q25): default follows run status.
  const [userView, setUserView] = useState<WorkflowView | null>(null);
  const [wfView, setWfView] = useState<WorkflowView>("workflow");
  const rf = useReactFlow();

  const placement = usePlacement();
  const { placement: placed, place, move, unplace, isPlaced, posOf } = placement;
  const rosterOrder = useRosterOrder();
  const collab = useCollabLinks();
  // Roster in the user's manual drag order (Managed Agents panel). Only affects that panel's
  // display; `agents` stays the source of truth for planning/sediment logic.
  const rosterAgents = useMemo(() => rosterOrder.ordered(agents), [rosterOrder, agents]);

  // Agents map with x/y overridden by the LIVE canvas placement, so all frame geometry
  // (run frame + static frame) tracks where the circles actually are.
  const agentsById = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const a of agents) {
      const p = posOf(a.id);
      m.set(a.id, p ? { ...a, x: p.x, y: p.y } : a);
    }
    return m;
  }, [agents, posOf]);

  useEffect(() => setUserView(null), [reviewRunId]);

  const wf = useWorkflowLayer(reviewRunId, wfView, agentsById);

  // agentId → the role the Orchestrator assigned it in the active run, painted on the canvas.
  const rolesById = useMemo(() => {
    const m = new Map<string, string>();
    for (const mem of wf.run?.team.members ?? []) if (mem.role) m.set(mem.agentId, mem.role);
    return m;
  }, [wf.run?.team.members]);

  useEffect(() => {
    if (userView) return setWfView(userView);
    const s = wf.run?.status;
    const planningLike = s === "draft" || s === "planning" || s === "awaiting_approval";
    setWfView(planningLike ? "workflow" : "overview");
  }, [userView, wf.run?.status]);

  // The static Team Frame node (a saved team dropped on the canvas, before any run). Hidden
  // once a run exists for it — the run-driven Team Frame takes over (no double frame).
  const staticFrameNode = useMemo<Node | null>(() => {
    if (!activeStaticTeam || reviewRunId) return null;
    const positions = activeStaticTeam.memberIds
      .map((id) => posOf(id))
      .filter((p): p is Pos => !!p);
    if (positions.length === 0) return null;
    const b = agentBounds(positions, { x: 160, y: 120, width: 240, height: 160 });
    return {
      id: STATIC_FRAME_ID,
      type: "staticTeamFrame",
      position: { x: b.x, y: b.y },
      draggable: true,
      selectable: false,
      deletable: false,
      zIndex: 0,
      data: { width: b.width, height: b.height, teamName: activeStaticTeam.name, memberCount: positions.length },
    };
  }, [activeStaticTeam, reviewRunId, posOf]);

  // Collaboration links between agent circles (the user wired them "一起做同一个任务"). Rendered as
  // dashed lilac edges; only shown while both endpoints are on the canvas.
  const collabEdges = useMemo<Edge[]>(
    () =>
      collab.pairs
        .filter(([a, b]) => isPlaced(a) && isPlaced(b))
        .map(([a, b]) => ({
          id: `collab:${a}::${b}`,
          source: a,
          target: b,
          deletable: true,
          zIndex: 0,
          style: { stroke: "#A58CFF", strokeDasharray: "5 4", strokeWidth: 2 },
        })),
    [collab.pairs, isPlaced],
  );

  // ids of agents that belong to some team (used to frame them + to bar them from box-select 组队).
  const teamedIds = useMemo(() => new Set(teams.flatMap((t) => t.memberIds)), [teams]);

  // A persistent frame around every team's on-canvas members. Hidden for the team that has the
  // active run (its run-driven Team Frame takes over — no double frame).
  const teamFrameNodes = useMemo<Node[]>(() => {
    const activeTeamId = wf.run?.team.id;
    return teams.flatMap((team) => {
      if (team.id === activeTeamId) return [];
      const positions = team.memberIds.map((id) => posOf(id)).filter((p): p is Pos => !!p);
      if (positions.length === 0) return [];
      const b = agentBounds(positions, { x: 160, y: 120, width: 240, height: 160 });
      return [
        {
          id: `teamframe:${team.id}`,
          type: "teamGroupFrame",
          position: { x: b.x, y: b.y },
          draggable: true,
          selectable: false,
          deletable: false,
          zIndex: 0,
          data: { teamId: team.id, width: b.width, height: b.height, teamName: team.name, memberCount: positions.length },
        } as Node,
      ];
    });
  }, [teams, posOf, placed, wf.run?.team.id]);

  // Single source of truth for the canvas nodes: team frames + agent nodes (placed subset) +
  // optional static team frame + the run's workflow nodes. We REUSE existing node objects by id so
  // React Flow keeps their internal state (selection, drag position) across rebuilds.
  // Workflow view is a focus mode for the task DAG: while it's active, every agent icon (and the
  // comm/collab edges between them) is hidden so the DAG is the only thing on screen; Overview
  // flips that — agents show, the DAG (already frame-gated to workflow view) doesn't.
  const hideAgents = !!wf.run && wfView === "workflow";
  useEffect(() => {
    setNodes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]));
      const agentNodes = hideAgents
        ? []
        : agents.filter((a) => isPlaced(a.id)).map((a) => byId.get(a.id) ?? toNode(a, posOf(a.id) ?? { x: 160, y: 140 }));
      return [...teamFrameNodes, ...(staticFrameNode ? [staticFrameNode] : []), ...agentNodes, ...wf.nodes];
    });
    setEdges([...(hideAgents ? [] : collabEdges), ...wf.edges]);
  }, [agents, placed, teamFrameNodes, staticFrameNode, wf.nodes, wf.edges, collabEdges, isPlaced, posOf, setNodes, setEdges, hideAgents]);

  useEffect(() => {
    if (!wf.run) return;
    const t = setTimeout(() => rf.fitView({ duration: 600, padding: 0.2 }), 60);
    return () => clearTimeout(t);
  }, [wf.run?.id, rf]);

  // A confirmed candidate is created on the backend → re-fetch so its avatar appears.
  const memberKey = (wf.run?.team.members ?? []).map((m) => m.agentId).join(",");
  useEffect(() => {
    if (!memberKey) return;
    listAgents().then(setAgents).catch(() => {});
  }, [memberKey]);

  const onPlan = useCallback(
    async (objective: string, requiredLeadAgentId?: string, workspaceDir?: string, mode?: "workflow" | "scrum") => {
      const pool = composerMembers ?? agents.filter((a) => isPlaced(a.id));
      const available = pool.map((a) => ({ id: a.id, name: a.name }));
      const constraints: Record<string, unknown> = {};
      if (requiredLeadAgentId) constraints.requiredLeadAgentId = requiredLeadAgentId;
      if (composerMembers) constraints.requiredMemberIds = composerMembers.map((a) => a.id);
      // Dispatching from a saved team → reuse its persistent id + name so team memory keeps
      // accumulating under the same teamId across reuse.
      const teamCtx = dispatchTeamCtx.current;
      if (teamCtx) {
        constraints.teamId = teamCtx.teamId;
        constraints.teamName = teamCtx.teamName;
      }

      const candidateIds = [requiredLeadAgentId, ...pool.map((a) => a.id)].filter(
        (id, i, arr): id is string => !!id && arr.indexOf(id) === i,
      );
      let planner = null;
      for (const id of candidateIds) {
        planner = await plannerCredentials(id);
        if (planner) break;
      }

      const run = await orchestration.proposeRun(
        objective,
        available,
        Object.keys(constraints).length ? constraints : undefined,
        planner ?? undefined,
        workspaceDir,
        mode,
      );
      setReviewRunId(run.id);
      setReviewOpen(true);
      setShowDock(true);
      // The run now owns this team — drop the static frame and dispatch context.
      setActiveStaticTeam(null);
      dispatchTeamCtx.current = null;
    },
    [agents, composerMembers, isPlaced],
  );

  const onOpenAdvanced = useCallback((id: string) => {
    setAdvancedId(id);
    hasApiKey(id).then(setHasKey);
  }, []);

  // Initial load — roster + reusable teams.
  useEffect(() => {
    listAgents().then(setAgents).catch((err) => console.error("Failed to load agents:", err));
    listTeams().then(setTeams).catch((err) => console.error("Failed to load teams:", err));
  }, []);

  // Restore the active run after a reload (dev HMR, manual refresh, or a crash). The run keeps
  // executing in the sidecar — the frontend just forgot which one to show — so re-attach to it
  // (prefer the persisted one, else the run holding the execution slot, else the most recent
  // non-terminal). Without this, an in-progress team's frame + task DAG "disappears" on refresh.
  useEffect(() => {
    let saved: string | null = null;
    try { saved = localStorage.getItem("mycosmos-active-run"); } catch { /* ignore */ }
    orchestration
      .listRuns()
      .then((runs) => {
        const terminal = new Set(["completed", "failed", "cancelled"]);
        const active = runs
          .filter((r) => !terminal.has(r.status))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        const restore =
          (saved && runs.find((r) => r.id === saved)) ??
          active.find((r) => r.holdsExecutionSlot) ??
          active[0];
        if (restore) {
          setReviewRunId(restore.id);
          setShowDock(true);
        }
      })
      .catch(() => {});
  }, []);

  // Persist which run is on screen so a reload can re-attach to it.
  useEffect(() => {
    try {
      if (reviewRunId) localStorage.setItem("mycosmos-active-run", reviewRunId);
      else localStorage.removeItem("mycosmos-active-run");
    } catch {
      /* ignore */
    }
  }, [reviewRunId]);

  // Remember whether the dock is open (header toggle / dock ✕ both flow through showDock).
  useEffect(() => {
    try { localStorage.setItem("mycosmos-dock-open", showDock ? "1" : "0"); } catch { /* ignore */ }
  }, [showDock]);

  // Dragging a Team Frame's header moves the whole team, live: every member circle (and, for
  // the run-driven frame, every task card) tracks the header by the same delta while the
  // gesture is in flight, not just once you let go. The frame's OWN position is still fully
  // derived from member/task positions (see frameBounds.ts) — we never store an independent
  // frame position — so what actually "moves" is everything the frame wraps, and the frame's
  // recomputed bounds land exactly under the header on every tick.
  //
  // frameDragRef freezes each member/task's position at drag START so every subsequent tick
  // computes an ABSOLUTE offset from that snapshot (frameStart → current node.position),
  // instead of accumulating small per-tick deltas (which would drift from rounding).
  interface FrameDragSnapshot {
    frameId: string;
    frameStart: Pos;
    memberStart: Record<string, Pos>;
    taskStart: Record<string, Pos>;
    isRunFrame: boolean;
  }
  const frameDragRef = useRef<FrameDragSnapshot | null>(null);

  const resolveFrameDrag = useCallback(
    (nodeId: string): FrameDragSnapshot | null => {
      const snapshotPositions = (ids: string[]): Record<string, Pos> => {
        const out: Record<string, Pos> = {};
        for (const id of ids) {
          const p = posOf(id);
          if (p) out[id] = p;
        }
        return out;
      };
      if (wf.isFrameId(nodeId) && wf.run) {
        const frameNode = wf.nodes.find((n) => n.id === nodeId);
        if (!frameNode) return null;
        const taskStart: Record<string, Pos> = {};
        for (const n of wf.nodes) {
          if (wf.isWorkflowNodeId(n.id) && !wf.isFrameId(n.id)) taskStart[n.id] = n.position;
        }
        return {
          frameId: nodeId,
          frameStart: frameNode.position,
          memberStart: snapshotPositions(wf.run.team.members.map((m) => m.agentId)),
          taskStart,
          isRunFrame: true,
        };
      }
      if (nodeId === STATIC_FRAME_ID && activeStaticTeam && staticFrameNode) {
        return {
          frameId: nodeId,
          frameStart: staticFrameNode.position,
          memberStart: snapshotPositions(activeStaticTeam.memberIds),
          taskStart: {},
          isRunFrame: false,
        };
      }
      if (nodeId.startsWith("teamframe:")) {
        const teamId = nodeId.slice("teamframe:".length);
        const team = teams.find((t) => t.id === teamId);
        const frameNode = teamFrameNodes.find((n) => n.id === nodeId);
        if (!team || !frameNode) return null;
        return {
          frameId: nodeId,
          frameStart: frameNode.position,
          memberStart: snapshotPositions(team.memberIds),
          taskStart: {},
          isRunFrame: false,
        };
      }
      return null;
    },
    [wf, posOf, activeStaticTeam, staticFrameNode, teams, teamFrameNodes],
  );

  const onFrameDragStart = useCallback(
    (_: unknown, node: Node) => {
      frameDragRef.current = resolveFrameDrag(node.id);
    },
    [resolveFrameDrag],
  );

  // Shared by the live (per-tick) and final (drop) frame-drag steps. Returns false when
  // `node` isn't the frame currently being dragged, so callers fall through to normal handling.
  const applyFrameDrag = useCallback(
    (node: Node, persist: boolean): boolean => {
      const snap = frameDragRef.current;
      if (!snap || snap.frameId !== node.id) return false;
      const dx = node.position.x - snap.frameStart.x;
      const dy = node.position.y - snap.frameStart.y;
      setNodes((prev) =>
        prev.map((n) => {
          const memberAt = snap.memberStart[n.id];
          if (memberAt) return { ...n, position: { x: memberAt.x + dx, y: memberAt.y + dy } };
          const taskAt = snap.taskStart[n.id];
          if (taskAt) return { ...n, position: { x: taskAt.x + dx, y: taskAt.y + dy } };
          return n;
        }),
      );
      if (persist) {
        for (const [id, start] of Object.entries(snap.memberStart)) {
          move(id, { x: start.x + dx, y: start.y + dy });
        }
        if (snap.isRunFrame && (dx || dy)) wf.translateWorkflow(dx, dy);
      }
      return true;
    },
    [setNodes, move, wf],
  );

  const onFrameDrag = useCallback(
    (_: unknown, node: Node) => {
      applyFrameDrag(node, false);
    },
    [applyFrameDrag],
  );

  const persistPosition = useCallback(
    (_: unknown, node: Node) => {
      if (applyFrameDrag(node, true)) {
        frameDragRef.current = null;
        return;
      }
      if (wf.isWorkflowNodeId(node.id)) {
        wf.onNodeDragStop(node.id, node.position);
        return;
      }
      if (node.type !== "agent") return;
      // Agent moved → record its canvas position in the placement store (no roster write).
      if (isPlaced(node.id)) move(node.id, node.position);

      // Dragging a member clearly OUT of its team's frame removes it from that team (Doc issue #3).
      const team = teams.find((t) => t.memberIds.includes(node.id));
      if (team && team.memberIds.length > 1) {
        const others = team.memberIds
          .filter((id) => id !== node.id)
          .map((id) => posOf(id))
          .filter((p): p is Pos => !!p);
        if (others.length) {
          const b = agentBounds(others, { x: 0, y: 0, width: 0, height: 0 });
          const m = 48; // slack beyond the frame before it counts as "dragged out"
          const inside =
            node.position.x >= b.x - m &&
            node.position.x <= b.x + b.width + m &&
            node.position.y >= b.y - m &&
            node.position.y <= b.y + b.height + m;
          if (!inside) {
            const name = node.id.split("@")[0];
            // Dragging out is easy to do by accident (a big canvas, a slightly-too-far drag) —
            // confirm before actually pulling the member out of the team roster. Cancelling just
            // leaves it where it was dropped; the frame bounds grow to cover it either way.
            if (confirm(`将 @${name} 移出「${team.name}」团队吗？`)) {
              removeTeamMember(team.id, node.id)
                .then(() => listTeams().then(setTeams))
                .catch((e) => alert(e instanceof Error ? e.message : String(e)));
            }
          }
        }
      }
    },
    [applyFrameDrag, wf, isPlaced, move, teams, posOf],
  );

  // A drag between two agent circles declares a collaboration link (not a task dependency); any
  // other connection is a workflow edge handled by the workflow layer.
  const onConnect = useCallback(
    (c: Connection) => {
      const isAgent = (id: string | null) => !!id && agents.some((a) => a.id === id);
      if (isAgent(c.source) && isAgent(c.target) && c.source !== c.target) {
        collab.link(c.source!, c.target!);
        return;
      }
      wf.onConnect(c);
    },
    [agents, collab, wf],
  );

  const onEdgesDelete = useCallback(
    (deleted: Edge[]) => {
      const wfEdges: Edge[] = [];
      for (const e of deleted) {
        if (e.id.startsWith("collab:")) {
          const [a, b] = e.id.slice("collab:".length).split("::");
          collab.unlink(a, b);
        } else {
          wfEdges.push(e);
        }
      }
      if (wfEdges.length) wf.onEdgesDelete(wfEdges);
    },
    [collab, wf],
  );

  const onNodeDoubleClick = useCallback(
    (_: unknown, node: Node) => {
      if (wf.isFrameId(node.id)) setUserView(wfView === "workflow" ? "overview" : "workflow");
    },
    [wf, wfView],
  );

  // Nodes removed from the canvas: agent nodes → unplace (stay in roster); workflow nodes →
  // hand to the workflow layer (deletes tasks when editable).
  const onNodesDelete = useCallback(
    (deleted: Node[]) => {
      for (const n of deleted) {
        if (n.type === "agent") {
          unplace(n.id);
          collab.clearFor(n.id);
        }
      }
      wf.onNodesDelete(deleted);
    },
    [wf, unplace],
  );

  const closeFrame = useCallback(() => {
    if (reviewRunId) {
      try { localStorage.removeItem(`mycosmos-wf-layout-${reviewRunId}`); } catch { /* ignore */ }
    }
    setReviewRunId(null);
    setReviewOpen(false);
  }, [reviewRunId]);

  const requestCloseFrame = useCallback(() => {
    const terminal = ["completed", "failed", "cancelled"].includes(wf.run?.status ?? "");
    if (terminal) closeFrame();
    else setConfirmCancel(true);
  }, [wf.run?.status, closeFrame]);

  const doCancel = useCallback(async () => {
    if (reviewRunId) await orchestration.cancel(reviewRunId).catch(() => {});
    setConfirmCancel(false);
    closeFrame();
  }, [reviewRunId, closeFrame]);

  // Pause interrupts the in-flight agent + halts scheduling; resume re-runs the interrupted
  // task. Both are fire-and-forget — the workflow-layer poll reflects the new status.
  const onPauseRun = useCallback(() => {
    if (reviewRunId) orchestration.pause(reviewRunId).catch(() => {});
  }, [reviewRunId]);
  const onResumeRun = useCallback(() => {
    if (reviewRunId) orchestration.start(reviewRunId).catch(() => {});
  }, [reviewRunId]);

  const frameControls = useMemo(() => {
    if (!reviewRunId) return null;
    const terminal = ["completed", "failed", "cancelled"].includes(wf.run?.status ?? "");
    return {
      view: wfView,
      setView: setUserView,
      onClose: requestCloseFrame,
      canClose: true,
      canCancel: !terminal,
      onPause: onPauseRun,
      onResume: onResumeRun,
    };
  }, [reviewRunId, wfView, wf.run?.status, requestCloseFrame, onPauseRun, onResumeRun]);

  const locate = useCallback(
    (id: string) => {
      const node = rf.getNode(id);
      if (!node) return;
      const w = node.measured?.width ?? 64;
      const h = node.measured?.height ?? 64;
      rf.setCenter(node.position.x + w / 2, node.position.y + h / 2, { zoom: 1.2, duration: 500 });
      setSelectedId(id);
      setNodes((nds) => nds.map((n) => ({ ...n, selected: n.id === id })));
    },
    [rf, setNodes],
  );

  // Create a new agent — into the ROSTER only (armory). It does NOT land on the canvas; the
  // user drags it out of the Managed Agents panel to field it.
  function addAgent() {
    const existing = new Set(agents.map((a) => a.id));
    let n = 1;
    while (existing.has(`agent-${n}@cosmos`)) n++;
    const name = `agent-${n}`;
    const backend = "astraea" as const;
    const agent: Agent = {
      id: `${name}@cosmos`,
      name,
      team: "cosmos",
      avatar: defaultAvatarForBackend(backend),
      backend,
      provider: needsProvider(backend) ? PROVIDERS[backend][0] : "",
      model: DEFAULT_MODELS[backend][0],
      personality: "",
      memory: "session",
      x: 0,
      y: 0,
    };
    saveAgent(agent).then(() => setAgents((prev) => [...prev, agent]));
  }

  // Drop a roster agent from the Managed Agents panel onto the canvas at the cursor.
  const onCanvasDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      const id = e.dataTransfer.getData(AGENT_DND_MIME);
      if (!id || isPlaced(id)) return;
      const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      place(id, { x: pos.x - 32, y: pos.y - 32 }); // center the ~64px circle on the cursor
      setSelectedId(id);
    },
    [rf, place, isPlaced],
  );

  // Field a run's members on the canvas so its Team Frame anchors to real circles (the DAG /
  // scrum board wraps them). Reused when re-attaching to a run from History.
  const fieldRunMembers = useCallback(
    (run: TeamRun) => {
      let slot = 0;
      for (const m of run.team.members) {
        if (!agents.some((a) => a.id === m.agentId)) continue; // member removed from the armory
        if (isPlaced(m.agentId)) continue;
        place(m.agentId, { x: 200 + (slot % 4) * 200, y: 160 + Math.floor(slot / 4) * 180 });
        slot++;
      }
    },
    [agents, isPlaced, place],
  );

  // Bootstrap a run from a bare @mention on an empty canvas (no active run). Connected agents share
  // one task; the rest get their own. Powers the chat room's "只需要 @ 就开干".
  const onBootstrap = useCallback(
    async (body: string, mentions: { name: string; agentId: string }[]) => {
      const { run } = await orchestration.bootstrapChat(body, mentions, collab.pairs);
      fieldRunMembers(run);
      setReviewRunId(run.id);
      setShowDock(true);
      setTimeout(() => rf.fitView({ duration: 500, padding: 0.2 }), 80);
    },
    [collab.pairs, fieldRunMembers, rf],
  );

  // Chat room can pull a new member into the live run ("@idle-agent 一起干"). Field any member
  // that isn't on the canvas yet so the newcomer's avatar shows up next to the frame.
  useEffect(() => {
    if (wf.run) fieldRunMembers(wf.run);
  }, [memberKey, agents, fieldRunMembers, wf.run]);

  // History → 「查看」: re-attach the canvas to a past/live run (recovery + browse). The run's
  // frame, completed tasks and workflow/scrum reappear exactly where they were.
  const openRun = useCallback(
    (run: TeamRun) => {
      fieldRunMembers(run);
      setActiveStaticTeam(null);
      setReviewRunId(run.id);
      setReviewOpen(true);
      setShowDock(true);
      setHistoryOpen(false);
      setTimeout(() => rf.fitView({ duration: 500, padding: 0.2 }), 80);
    },
    [fieldRunMembers, rf],
  );

  // History → 「继续任务」: resume a stopped run. Paused → picks up where it left off; terminal →
  // re-opens (keeps completed tasks, resets the rest) and re-runs on the SAME workflow/scrum.
  // Fire-and-forget: the workflow-layer poll reflects the new status once the sidecar advances.
  const continueRun = useCallback(
    (run: TeamRun) => {
      openRun(run);
      orchestration.continueRun(run.id).catch((err) => console.error("Failed to continue run:", err));
    },
    [openRun],
  );

  // History → 「删除」: permanently delete a run (record + optionally its workspace files). If the
  // deleted run was on the canvas, detach it; drop its persisted task layout too.
  const deleteRun = useCallback(
    async (run: TeamRun, purgeWorkspace: boolean) => {
      const res = await orchestration.deleteRun(run.id, purgeWorkspace);
      if (reviewRunId === run.id) {
        setReviewRunId(null);
        setReviewOpen(false);
      }
      try { localStorage.removeItem(`mycosmos-wf-layout-${run.id}`); } catch { /* ignore */ }
      return res;
    },
    [reviewRunId],
  );

  // 「派任务」 on the static frame → open the composer preset with these members, carrying the
  // team's persistent id so the run reuses it.
  const dispatchStaticTeam = useCallback(() => {
    if (!activeStaticTeam) return;
    const members = activeStaticTeam.memberIds
      .map((id) => agents.find((a) => a.id === id))
      .filter((a): a is Agent => !!a);
    dispatchTeamCtx.current = { teamId: activeStaticTeam.teamId, teamName: activeStaticTeam.name };
    setComposerMembers(members);
    setComposerOpen(true);
  }, [activeStaticTeam, agents]);

  const staticFrameCtx = useMemo(
    () =>
      activeStaticTeam
        ? { teamName: activeStaticTeam.name, onDispatch: dispatchStaticTeam, onDismiss: () => setActiveStaticTeam(null) }
        : null,
    [activeStaticTeam, dispatchStaticTeam],
  );

  function onRenameTeam(team: Team, name: string) {
    saveTeam({ ...team, name }).then(() => listTeams().then(setTeams));
  }

  // Confirm the box-select naming modal → create the team (lead = first member). Optionally jump
  // straight into Plan a Team preset with these members.
  async function confirmCreateTeam() {
    if (!teamNaming) return;
    const name = teamNameDraft.trim() || "新队伍";
    try {
      const team = await createTeam(name, teamNaming.memberIds, teamNaming.memberIds[0] ?? null);
      await listTeams().then(setTeams);
      setSelectedAgentIds([]);
      if (teamNaming.thenPlan) {
        dispatchTeamCtx.current = { teamId: team.id, teamName: team.name };
        setComposerMembers(agents.filter((a) => team.memberIds.includes(a.id)));
        setComposerOpen(true);
      }
      setTeamsOpen(true);
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e)); // one-team violation etc.
      return;
    }
    setTeamNaming(null);
  }

  // Teams-panel member management (Doc §A). All go through the constrained backend commands.
  const onCreateTeamFromPanel = useCallback((name: string, memberIds: string[]) => {
    createTeam(name, memberIds, memberIds[0] ?? null)
      .then(() => listTeams().then(setTeams))
      .catch((e) => alert(e instanceof Error ? e.message : String(e)));
  }, []);
  const onAddMember = useCallback((teamId: string, agentId: string) => {
    addTeamMember(teamId, agentId)
      .then(() => listTeams().then(setTeams))
      .catch((e) => alert(e instanceof Error ? e.message : String(e)));
  }, []);
  const onRemoveMember = useCallback((teamId: string, agentId: string) => {
    // Intercept a busy member: cancel its in-flight work first (Doc §A). The run's own cancel is
    // heavy; for now we just refuse with a clear message if it's the active run's member.
    if (wf.run && wf.run.status === "running" && wf.run.team.members.some((m) => m.agentId === agentId)) {
      if (!confirm("该成员正在当前任务里干活，移除会中断它的工作。确定移除吗？")) return;
    }
    removeTeamMember(teamId, agentId)
      .then(() => listTeams().then(setTeams))
      .catch((e) => alert(e instanceof Error ? e.message : String(e)));
  }, [wf.run]);
  const onSetLeader = useCallback((teamId: string, agentId: string) => {
    setTeamLeader(teamId, agentId)
      .then(() => listTeams().then(setTeams))
      .catch((e) => alert(e instanceof Error ? e.message : String(e)));
  }, []);

  // Teams panel「Group Chat」: field the team's members on the canvas, fit the view to them, and
  // open the dock focused on that team's chat (Doc §E: 打开 Group Chat 同时把画布定位到该队).
  const openTeamGroupChat = useCallback(
    (team: Team) => {
      const pts: Pos[] = [];
      let slot = 0;
      for (const id of team.memberIds) {
        if (!agents.some((a) => a.id === id)) continue; // member removed from the roster
        const existing = posOf(id);
        if (existing) {
          pts.push(existing);
        } else {
          const p = { x: 220 + (slot % 4) * 190, y: 170 + Math.floor(slot / 4) * 170 };
          place(id, p);
          pts.push(p);
        }
        slot++;
      }
      setChatTeamId(team.id);
      setShowDock(true);
      setTeamsOpen(false);
      if (pts.length) {
        const xs = pts.map((p) => p.x);
        const ys = pts.map((p) => p.y);
        setTimeout(
          () =>
            rf.fitBounds(
              {
                x: Math.min(...xs) - 90,
                y: Math.min(...ys) - 90,
                width: Math.max(...xs) - Math.min(...xs) + 260,
                height: Math.max(...ys) - Math.min(...ys) + 260,
              },
              { duration: 500 },
            ),
          120,
        );
      }
    },
    [agents, posOf, place, rf],
  );

  // Default the focused chat team to the active run's team, else the first team.
  useEffect(() => {
    setChatTeamId((cur) => cur ?? wf.run?.team.id ?? teams[0]?.id ?? null);
  }, [wf.run?.team.id, teams]);

  function onDeleteTeam(id: string) {
    deleteTeam(id).then(() => {
      listTeams().then(setTeams);
      setActiveStaticTeam((cur) => (cur?.teamId === id ? null : cur));
    });
  }

  function onSaveAdvanced(draft: Agent, apiKey: string | null) {
    saveAgent(draft).then(() => {
      if (apiKey != null) setApiKey(draft.id, apiKey).then(() => setHasKey(apiKey.length > 0));
      setAgents((prev) => prev.map((a) => (a.id === draft.id ? draft : a)));
    });
  }

  // Destroy an agent from the roster (armory) — also pull it off the canvas.
  function onDeleteAgent(id: string) {
    deleteAgent(id).then(() => {
      setAgents((prev) => prev.filter((a) => a.id !== id));
      unplace(id);
      collab.clearFor(id);
      if (selectedId === id) setSelectedId(null);
      if (advancedId === id) setAdvancedId(null);
    });
  }

  const advancedAgent = agents.find((a) => a.id === advancedId) ?? null;
  const selectedTask = wf.run?.workflow.tasks.find((t) => t.id === selectedTaskId) ?? null;
  const placedCount = agents.filter((a) => isPlaced(a.id)).length;

  return (
    <div className="flex h-screen flex-col bg-cosmos-bg text-cosmos-ink">
      <header className="flex items-center justify-between border-b border-cosmos-line bg-cosmos-panel/80 px-6 py-3 backdrop-blur-xl">
        <div className="flex items-center gap-2.5">
          <Logo size={26} />
          <Wordmark className="text-[17px]" />
          <span className="ml-1 rounded-full border border-cosmos-line px-2 py-0.5 text-[10px] font-medium tracking-wide text-cosmos-muted">
            v0.1.0
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => { setManagedOpen((o) => !o); setTeamsOpen(false); setHistoryOpen(false); }}
            className={`rounded-lg border px-3.5 py-1.5 text-sm font-semibold transition ${
              managedOpen ? "border-cosmos-accent bg-cosmos-accent/10 text-cosmos-accent" : "border-cosmos-line text-cosmos-ink hover:bg-cosmos-bg"
            }`}
          >
            Managed Agents
          </button>
          <button
            onClick={() => { setTeamsOpen((o) => !o); setManagedOpen(false); setHistoryOpen(false); }}
            className={`rounded-lg border px-3.5 py-1.5 text-sm font-semibold transition ${
              teamsOpen ? "border-cosmos-accent bg-cosmos-accent/10 text-cosmos-accent" : "border-cosmos-line text-cosmos-ink hover:bg-cosmos-bg"
            }`}
          >
            Teams
          </button>
          <button
            onClick={() => { setHistoryOpen((o) => !o); setManagedOpen(false); setTeamsOpen(false); }}
            className={`rounded-lg border px-3.5 py-1.5 text-sm font-semibold transition ${
              historyOpen ? "border-cosmos-accent bg-cosmos-accent/10 text-cosmos-accent" : "border-cosmos-line text-cosmos-ink hover:bg-cosmos-bg"
            }`}
          >
            历史任务
          </button>
          <button
            onClick={() => setShowDock((o) => !o)}
            className={`rounded-lg border px-3.5 py-1.5 text-sm font-semibold transition ${
              showDock ? "border-cosmos-accent bg-cosmos-accent/10 text-cosmos-accent" : "border-cosmos-line text-cosmos-ink hover:bg-cosmos-bg"
            }`}
          >
            Team Activity
          </button>
          {reviewRunId && !reviewOpen && (
            <button
              onClick={() => setReviewOpen(true)}
              className="rounded-lg bg-cosmos-accent px-3.5 py-1.5 text-sm font-semibold text-white transition hover:opacity-90"
            >
              {wf.run?.status === "running"
                ? "In Progress"
                : wf.run && ["paused", "completed", "failed", "cancelled"].includes(wf.run.status)
                  ? "Team Panel"
                  : "Review & Start"}
            </button>
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <div className="cosmos-canvas relative min-w-0 flex-1" onDrop={onCanvasDrop} onDragOver={(e) => e.preventDefault()}>
          {placedCount === 0 && !reviewRunId && (
            <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center">
              <div className="flex flex-col items-center gap-5">
                <div className="opacity-40 animate-twinkle">
                  <Logo size={96} />
                </div>
                <p className="max-w-md text-center text-sm leading-relaxed text-cosmos-muted">
                  画布是一片深空 —— 打开
                  <span className="text-cosmos-ink">「Managed Agents」</span>
                  把 agent 拖进来，框选几个
                  <span className="text-cosmos-lilac">组队</span>
                  （或在
                  <span className="text-cosmos-ink">「Teams」</span>
                  里新建）；建好队后在
                  <span className="text-cosmos-ink">「Team Activity」</span>
                  的 Group Chat 里 @成员派活。
                </p>
              </div>
            </div>
          )}
          {selectedAgentIds.length >= 2 && (
            <div className="absolute left-1/2 top-3 z-10 flex -translate-x-1/2 items-center gap-3 rounded-xl border border-cosmos-line bg-cosmos-panel px-3 py-1.5 shadow-popup">
              <span className="text-xs text-cosmos-ink">已选 {selectedAgentIds.length} 个 agent</span>
              <button
                onClick={() => {
                  setTeamNameDraft("");
                  setTeamNaming({ memberIds: [...selectedAgentIds], thenPlan: true });
                }}
                className="rounded-lg bg-cosmos-accent px-3 py-1 text-xs font-semibold text-white transition hover:opacity-90"
              >
                组队并派任务
              </button>
            </div>
          )}
          {wf.run && wfView === "workflow" && (
            <div className="absolute right-3 top-3 z-10 flex items-center gap-2 rounded-xl border border-cosmos-line bg-cosmos-panel px-2 py-1.5 shadow-popup">
              {wf.editable && (
                <button
                  onClick={wf.addTask}
                  className="rounded-lg bg-cosmos-accent px-2 py-1 text-xs font-semibold text-white transition hover:opacity-90"
                  title="新增一个任务节点"
                >
                  + 任务
                </button>
              )}
              <button
                onClick={wf.relayout}
                className="rounded-lg px-2 py-1 text-xs text-cosmos-ink transition hover:bg-cosmos-bg"
                title="重排未固定的任务节点（手动摆过的保持不动）"
              >
                整理布局
              </button>
              <button
                onClick={wf.relayoutAll}
                className="rounded-lg px-2 py-1 text-xs text-cosmos-muted transition hover:bg-cosmos-bg"
                title="全部重新自动布局，清除固定"
              >
                全部重新布局
              </button>
            </div>
          )}
          <CanvasProvider
            value={{ agentsById, rolesById, runStates, onOpenAdvanced, onRemoveFromCanvas: (id) => { unplace(id); collab.clearFor(id); setSelectedId(null); }, selectionCount: selectedAgentIds.length, frame: frameControls, staticFrame: staticFrameCtx, onOpenTeamChat: (teamId) => { const t = teams.find((x) => x.id === teamId); if (t) openTeamGroupChat(t); } }}
          >
            <ReactFlow
              nodes={nodes}
              edges={edges}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onEdgesDelete={onEdgesDelete}
              onNodesDelete={onNodesDelete}
              onNodeDragStart={onFrameDragStart}
              onNodeDrag={onFrameDrag}
              onNodeDragStop={persistPosition}
              onNodeDoubleClick={onNodeDoubleClick}
              onSelectionChange={({ nodes: sel }) =>
                // Team members can't be box-selected into a NEW team (they're already in one) —
                // only team-less agents count toward 组队 (Doc issue #3).
                setSelectedAgentIds(
                  sel.filter((n) => n.type === "agent" && !teamedIds.has(n.id)).map((n) => n.id),
                )
              }
              onNodeClick={(_, node) => {
                if (node.type === "task") setSelectedTaskId(wf.stripPrefix(node.id));
                else if (node.type === "agent") setSelectedId(node.id);
              }}
              onPaneClick={() => {
                setSelectedId(null);
                setSelectedTaskId(null);
              }}
              nodeTypes={nodeTypes}
              nodesConnectable={wf.editable || tool === "select"}
              nodesDraggable={tool === "select"}
              panOnDrag={tool === "hand"}
              selectionOnDrag={tool === "select"}
              deleteKeyCode={["Backspace", "Delete"]}
              fitView
              proOptions={{ hideAttribution: true }}
            >
              <Background variant={BackgroundVariant.Dots} gap={28} size={1} color="#2b2f52" />
              <Controls showInteractive={false} />
            </ReactFlow>
          </CanvasProvider>

          <CanvasToolbar
            tool={tool}
            onTool={setTool}
            hint={wf.editable ? "拖 Task 端点连依赖 · Del 删除" : undefined}
          />

          {selectedTask && wf.run && (
            <TaskInspector
              task={selectedTask}
              members={wf.run.team.members}
              editable={wf.editable}
              onEdit={wf.editTask}
              onDelete={(id) => {
                wf.removeTask(id);
                setSelectedTaskId(null);
              }}
              onClose={() => setSelectedTaskId(null)}
            />
          )}
        </div>

        {reviewRunId && reviewOpen && (
          <ReviewPanel runId={reviewRunId} onClose={() => setReviewOpen(false)} />
        )}
      </div>

      <ManagedAgentsPanel
        open={managedOpen}
        agents={rosterAgents}
        isPlaced={isPlaced}
        onNewAgent={addAgent}
        onOpenConfig={onOpenAdvanced}
        onLocate={locate}
        onReorder={(draggedId, targetId, before) =>
          rosterOrder.reorder(rosterAgents.map((a) => a.id), draggedId, targetId, before)
        }
        onClose={() => setManagedOpen(false)}
      />

      <TeamsPanel
        open={teamsOpen}
        teams={teams}
        agents={agents}
        agentsById={agentsById}
        activeTeamId={chatTeamId}
        onRename={onRenameTeam}
        onDelete={onDeleteTeam}
        onCreate={onCreateTeamFromPanel}
        onAddMember={onAddMember}
        onRemoveMember={onRemoveMember}
        onSetLeader={onSetLeader}
        onOpenChat={openTeamGroupChat}
        onClose={() => setTeamsOpen(false)}
      />

      <HistoryPanel
        open={historyOpen}
        activeRunId={reviewRunId}
        onOpenRun={openRun}
        onContinueRun={continueRun}
        onDeleteRun={deleteRun}
        onClose={() => setHistoryOpen(false)}
      />

      {showDock && (
        <ActivityDock
          onClose={() => setShowDock(false)}
          runId={reviewRunId}
          agents={agents.map((a) => ({ id: a.id, name: a.name }))}
          teams={teams}
          activeRunTeamId={wf.run?.team.id ?? null}
          focusedTeamId={chatTeamId}
          onFocusTeam={setChatTeamId}
          runBusy={wf.run?.workflow.tasks.some((t) => t.status === "running") ?? false}
          onDispatched={(rid) => { setReviewRunId(rid); setShowDock(true); }}
          onBootstrap={onBootstrap}
        />
      )}

      {advancedAgent && (
        <AdvancedConfigModal
          agent={advancedAgent}
          hasKey={hasKey}
          onSave={onSaveAdvanced}
          onDelete={onDeleteAgent}
          onClose={() => setAdvancedId(null)}
        />
      )}

      {composerOpen && (
        <GlobalComposer
          agents={composerMembers ?? agents.filter((a) => isPlaced(a.id))}
          onPlan={onPlan}
          onClose={() => {
            setComposerOpen(false);
            setComposerMembers(null);
            dispatchTeamCtx.current = null;
          }}
        />
      )}

      {teamNaming && (
        <div className="fixed inset-0 z-[70] grid place-items-center bg-black/40 p-4" onClick={() => setTeamNaming(null)}>
          <div className="w-[380px] rounded-2xl bg-cosmos-panel p-5 shadow-popup" onClick={(e) => e.stopPropagation()}>
            <h2 className="mb-1 text-sm font-semibold text-cosmos-ink">给这支队伍起个名字</h2>
            <p className="mb-3 text-xs text-cosmos-muted">
              {teamNaming.memberIds.length} 名成员 · 第一个成员默认为队长（可稍后在 Teams 面板更改）
            </p>
            <input
              autoFocus
              value={teamNameDraft}
              onChange={(e) => setTeamNameDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void confirmCreateTeam(); }}
              placeholder="例如：研究小队"
              className="mb-4 w-full rounded-lg border border-cosmos-line bg-cosmos-surface px-3 py-2 text-sm text-cosmos-ink outline-none focus:border-cosmos-accent"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setTeamNaming(null)}
                className="rounded-lg border border-cosmos-line px-3 py-1.5 text-sm text-cosmos-ink transition hover:bg-cosmos-surface"
              >
                取消
              </button>
              <button
                onClick={() => void confirmCreateTeam()}
                className="rounded-lg bg-cosmos-accent px-3 py-1.5 text-sm font-semibold text-white transition hover:opacity-90"
              >
                {teamNaming.thenPlan ? "建队并派任务" : "建队"}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmCancel && (
        <div className="fixed inset-0 z-[70] grid place-items-center bg-black/40 p-4" onClick={() => setConfirmCancel(false)}>
          <div className="w-[360px] rounded-2xl bg-cosmos-panel p-5 shadow-popup" onClick={(e) => e.stopPropagation()}>
            <h2 className="mb-1 text-sm font-semibold text-cosmos-ink">取消这次任务？</h2>
            <p className="mb-4 text-xs text-cosmos-muted">
              队伍将停止并从画布移除，正在执行的任务会被取消。此操作不可撤销。
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmCancel(false)}
                className="rounded-lg border border-cosmos-line px-3 py-1.5 text-sm text-cosmos-ink transition hover:bg-cosmos-bg"
              >
                返回
              </button>
              <button
                onClick={doCancel}
                className="rounded-lg bg-cosmos-error px-3 py-1.5 text-sm font-semibold text-white transition hover:opacity-90"
              >
                确认取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <ReactFlowProvider>
      <Canvas />
    </ReactFlowProvider>
  );
}
