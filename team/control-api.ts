// Local control API for the Orchestrator. Separate from the agent-facing /mcp/* route.
// Drives the Team Run lifecycle (create → plan → approve → start → pause) and exposes
// the event stream. Guarded by a bearer token — "localhost is safe" is not enough.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OrchestrationRuntime } from "./orchestration-runtime.ts";
import type { CreateTeamRunInput, TeamRun } from "./orchestration-types.ts";

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf-8");
  return raw ? JSON.parse(raw) : {};
}

async function dispatch(runtime: OrchestrationRuntime, runId: string, action: string) {
  switch (action) {
    case "plan": return runtime.plan(runId);
    case "approve": return runtime.requestApproval(runId);
    case "start": return runtime.start(runId);
    case "continue": return runtime.continueRun(runId);
    case "pause": return runtime.pause(runId);
    case "cancel": return runtime.cancel(runId);
    default: throw new Error(`unknown action: ${action}`);
  }
}

/**
 * Handle a /control/* request. Returns true if it owned the request (so the caller
 * can fall through to the MCP router otherwise). Requires `Authorization: Bearer <token>`.
 */
export async function handleControlRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: OrchestrationRuntime,
  token: string,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith("/control")) return false;

  if (req.headers["authorization"] !== `Bearer ${token}`) {
    send(res, 401, { error: "unauthorized" });
    return true;
  }

  const parts = url.pathname.split("/").filter(Boolean); // control / <resource> / <id?> / <action?>
  try {
    if (parts[1] === "events" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0");
      send(res, 200, { events: runtime.getEvents(Number.isFinite(since) ? since : 0) });
      return true;
    }

    // Auto-plan: { objective, agents, constraints? } → proposed Team Run (Planner + Controller).
    if (parts[1] === "plan" && parts.length === 2 && req.method === "POST") {
      const body = (await readJson(req)) as Parameters<OrchestrationRuntime["proposeRun"]>[0];
      send(res, 201, { run: await runtime.proposeRun(body) });
      return true;
    }

    // Bootstrap a run straight from a canvas @mention (no active run yet). Body:
    // { body, mentions, links? } → creates + starts a lightweight run, returns it + the seed chat.
    if (parts[1] === "chat" && parts.length === 2 && req.method === "POST") {
      const body = (await readJson(req)) as Parameters<OrchestrationRuntime["bootstrapChat"]>[0];
      send(res, 201, await runtime.bootstrapChat(body));
      return true;
    }

    // Preview whether a chat line would dispatch a task, with zero side effects — the frontend
    // asks this before actually sending, so it can confirm with the user first. Body: { body,
    // mentions? } → { workLike, instruction }.
    if (parts[1] === "teams" && parts.length === 5 && parts[3] === "chat" && parts[4] === "classify" && req.method === "POST") {
      const body = (await readJson(req)) as Parameters<OrchestrationRuntime["classifyChatIntent"]>[0];
      send(res, 200, runtime.classifyChatIntent(body));
      return true;
    }

    // Team Group Chat (run-less). GET reads a team's whole transcript; POST sends a line and
    // returns the messages the turn produced (the user line + any idle quick replies).
    if (parts[1] === "teams" && parts.length === 4 && parts[3] === "chat") {
      const teamId = decodeURIComponent(parts[2]);
      if (req.method === "GET") {
        const since = Number(url.searchParams.get("since") ?? "0");
        send(res, 200, { messages: runtime.getTeamChat(teamId, Number.isFinite(since) ? since : 0) });
        return true;
      }
      if (req.method === "POST") {
        const body = (await readJson(req)) as Parameters<OrchestrationRuntime["sendTeamChat"]>[0];
        send(res, 201, await runtime.sendTeamChat(body));
        return true;
      }
    }

    if (parts[1] === "runs") {
      if (parts.length === 2 && req.method === "GET") {
        send(res, 200, { runs: runtime.snapshot() });
        return true;
      }
      if (parts.length === 2 && req.method === "POST") {
        const run = await runtime.createRun((await readJson(req)) as CreateTeamRunInput);
        send(res, 201, { run });
        return true;
      }
      const runId = parts[2];
      if (parts.length === 3 && req.method === "GET") {
        send(res, 200, { run: runtime.getRun(runId) });
        return true;
      }
      // Permanently delete a run. ?purgeWorkspace=1 also rm -rf's its workspace files (freeing
      // disk); the runtime refuses to purge anything outside the managed root.
      if (parts.length === 3 && req.method === "DELETE") {
        const purge = url.searchParams.get("purgeWorkspace") === "1";
        send(res, 200, { deleted: true, ...(await runtime.deleteRun(runId, purge)) });
        return true;
      }
      // Delete preview: the exact workspace folder (+ whether it's purgeable) for the dialog.
      if (parts.length === 4 && parts[3] === "workspace" && req.method === "GET") {
        send(res, 200, runtime.workspaceInfo(runId));
        return true;
      }
      if (parts.length === 4 && parts[3] === "workflow" && req.method === "POST") {
        const body = (await readJson(req)) as { tasks: TeamRun["workflow"]["tasks"] };
        send(res, 200, { run: await runtime.updateWorkflow(runId, body.tasks) });
        return true;
      }
      // Chat room: GET reads the transcript (since=<seq>); POST sends a human line and returns
      // every message the turn produced (the line + any dispatch/status replies).
      if (parts.length === 4 && parts[3] === "chat") {
        if (req.method === "GET") {
          const since = Number(url.searchParams.get("since") ?? "0");
          send(res, 200, { messages: runtime.getChat(runId, Number.isFinite(since) ? since : 0) });
          return true;
        }
        if (req.method === "POST") {
          const body = (await readJson(req)) as Parameters<OrchestrationRuntime["sendChat"]>[1];
          send(res, 201, { messages: await runtime.sendChat(runId, body) });
          return true;
        }
      }
      // Confirm / reject a proposed candidate member (Q8): /runs/:id/members/:tid/confirm|reject
      if (parts.length === 6 && parts[3] === "members" && req.method === "POST") {
        const tid = decodeURIComponent(parts[4]);
        if (parts[5] === "confirm") {
          const body = (await readJson(req)) as { name?: string };
          send(res, 200, { run: await runtime.confirmProposedMember(runId, tid, body.name) });
          return true;
        }
        if (parts[5] === "reject") {
          send(res, 200, { run: await runtime.rejectProposedMember(runId, tid) });
          return true;
        }
      }
      if (parts.length === 4 && req.method === "POST") {
        send(res, 200, { run: await dispatch(runtime, runId, parts[3]) });
        return true;
      }
    }

    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 400, { error: e instanceof Error ? e.message : String(e) });
  }
  return true;
}
