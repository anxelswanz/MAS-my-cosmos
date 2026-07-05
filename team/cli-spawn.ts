// Shared subprocess lifecycle for spawning real CLIs (claude, codex) as agent backends —
// the "spawn a CLI child process, feed it a prompt over stdin, parse its NDJSON stdout
// stream" pattern (see Document/Doc v0.1.0's Claude/Codex connection notes). Stdout AND
// stderr both reset the idle timer, since Claude's thinking/tool-call chatter goes to
// stderr — watching stdout alone would misread "thinking" as "hung".
import { spawn } from "node:child_process";

export interface CliSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number; // idle timeout; <= 0 disables it. Default 30 minutes.
  killGraceMs?: number; // delay between SIGTERM and SIGKILL. Default 3s.
}

export interface CliSpawnResult {
  exitCode: number;
  events: unknown[]; // successfully JSON.parse'd stdout lines, in order
  stdout: string;
  stderr: string;
}

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_KILL_GRACE_MS = 3_000;

export function spawnNdjsonCli(spec: CliSpawnSpec): Promise<CliSpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const killGraceMs = spec.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    let stdoutBuf = "";
    let stderrBuf = "";
    let timer: ReturnType<typeof setTimeout> | undefined;

    const killNow = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), killGraceMs);
    };

    const resetTimer = () => {
      if (timeoutMs <= 0) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(killNow, timeoutMs);
    };
    resetTimer();

    const onAbort = () => killNow();
    if (spec.signal) {
      if (spec.signal.aborted) onAbort();
      else spec.signal.addEventListener("abort", onAbort, { once: true });
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      spec.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString();
      resetTimer();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString();
      resetTimer();
    });

    child.on("error", (e) => {
      cleanup();
      reject(e);
    });

    child.on("close", (code) => {
      cleanup();
      const events: unknown[] = [];
      for (const line of stdoutBuf.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          events.push(JSON.parse(trimmed));
        } catch {
          // Some CLIs interleave plain-text banners/prompts with NDJSON — ignore those lines.
        }
      }
      resolve({ exitCode: code ?? 1, events, stdout: stdoutBuf, stderr: stderrBuf });
    });

    if (spec.stdin !== undefined) child.stdin.write(spec.stdin);
    child.stdin.end();
  });
}
