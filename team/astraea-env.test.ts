import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAstraeaEnvCredentials } from "./astraea-env.ts";

let dir: string;
let envPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "astraea-env-"));
  envPath = join(dir, ".env");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("reads the selected provider + its key + model (deepseek)", () => {
  writeFileSync(envPath, "PROVIDER=deepseek\nDEEPSEEK_API_KEY=sk-ds\nDEEPSEEK_MODEL=deepseek-v4-pro\n");
  expect(readAstraeaEnvCredentials(envPath)).toEqual({
    provider: "deepseek",
    apiKey: "sk-ds",
    model: "deepseek-v4-pro",
  });
});

test("defaults to anthropic when PROVIDER is unset", () => {
  writeFileSync(envPath, "# my keys\nANTHROPIC_API_KEY=sk-an\n\n");
  expect(readAstraeaEnvCredentials(envPath)).toEqual({
    provider: "anthropic",
    apiKey: "sk-an",
    model: "claude-sonnet-4-6",
  });
});

test("honours the moonshot alias and KIMI_BASE_URL", () => {
  writeFileSync(envPath, "PROVIDER=moonshot\nMOONSHOT_API_KEY=sk-k\nKIMI_BASE_URL=https://api.moonshot.ai/v1\n");
  expect(readAstraeaEnvCredentials(envPath)).toEqual({
    provider: "kimi",
    apiKey: "sk-k",
    model: "kimi-k2-0905-preview",
    baseUrl: "https://api.moonshot.ai/v1",
  });
});

test("returns null when the selected provider has no key", () => {
  writeFileSync(envPath, "PROVIDER=deepseek\n");
  expect(readAstraeaEnvCredentials(envPath)).toBeNull();
});

test("returns null when the env file is missing", () => {
  expect(readAstraeaEnvCredentials(join(dir, "nope.env"))).toBeNull();
});
