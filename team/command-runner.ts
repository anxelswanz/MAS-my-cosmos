// Executable-verdict runner for Scrum acceptance. The Evaluator OWNS the acceptance criteria
// but they must be EXECUTABLE — a real command whose exit code is the verdict, not a vibe.
// The orchestrator (not the Evaluator agent) runs the command in the shared workspace so the
// verdict is objective. Injectable so tests can supply a deterministic fake.
import { spawn } from "node:child_process";

export interface CommandVerdict {
  passed: boolean; // exit code === 0
  exitCode: number;
  output: string; // combined stdout+stderr, capped
}

export interface CommandRunner {
  run(command: string, cwd: string, timeoutMs?: number): Promise<CommandVerdict>;
}

const OUTPUT_CAP = 4000;
const DEFAULT_TIMEOUT = 5 * 60_000;

export class LocalCommandRunner implements CommandRunner {
  run(command: string, cwd: string, timeoutMs = DEFAULT_TIMEOUT): Promise<CommandVerdict> {
    return new Promise((resolve) => {
      let output = "";
      const child = spawn("sh", ["-c", command], { cwd });
      const timer = setTimeout(() => {
        output += `\n[timed out after ${timeoutMs}ms]`;
        child.kill("SIGKILL");
      }, timeoutMs);
      const append = (d: Buffer) => {
        if (output.length < OUTPUT_CAP) output += d.toString();
      };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.on("error", (e) => {
        clearTimeout(timer);
        resolve({ passed: false, exitCode: -1, output: (output + String(e)).slice(0, OUTPUT_CAP) });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ passed: code === 0, exitCode: code ?? -1, output: output.slice(0, OUTPUT_CAP) });
      });
    });
  }
}
