// Advanced configuration — a centered modal opened from the popup's gear button.
// Full agent config incl. the avatar picker (built-in gallery + upload; no emoji).
// api_key is written to the OS keychain, never into the JSON config.
import { useEffect, useMemo, useRef, useState } from "react";
import { astraeaProviders, readAgentDoc, writeAgentDoc } from "../lib/api";
import { Avatar, GALLERY } from "../lib/Avatar";
import { defaultAvatarForBackend } from "../lib/backendLogos";
import { Markdown } from "../lib/Markdown";
import type { Agent, Backend, MemoryStrategy } from "../types";
import { BACKENDS, DEFAULT_MODELS, MEMORY_STRATEGIES, PROVIDERS, WIRED_BACKENDS, needsProvider } from "../types";

interface Props {
  agent: Agent;
  hasKey: boolean;
  onSave: (agent: Agent, apiKey: string | null) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}

const FIELD =
  "w-full rounded-lg border border-cosmos-line bg-cosmos-bg px-3 py-2 text-sm text-cosmos-ink outline-none focus:border-cosmos-accent";
const LABEL = "mb-1 block text-xs font-semibold text-cosmos-muted";

export function AdvancedConfigModal({ agent, hasKey, onSave, onDelete, onClose }: Props) {
  const [draft, setDraft] = useState<Agent>(agent);
  const [apiKey, setApiKey] = useState("");
  // Providers configured in the global astraea .env; MyCosmos only offers these. Null =
  // still loading; empty array = astraea has none (we then fall back to the full list so
  // the user isn't locked out of a machine that hasn't configured astraea yet).
  const [configured, setConfigured] = useState<string[] | null>(null);
  // Identity documents (folder layout). Only SOUL.md (role/persona) is user-editable here.
  // EXPERIENCE.md (resume) is auto-generated — shown read-only. MEMORY.md is the agent's own
  // bounded notes — neither shown nor editable from the UI (the agent owns it).
  const [soul, setSoul] = useState("");
  const [experience, setExperience] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  // Close on backdrop click, but ONLY when the press STARTED on the backdrop. Otherwise a
  // text drag-select inside a field that happens to release over the backdrop would fire a
  // click on it and wrongly close the modal (reported: select-all in 名称 closed the popup).
  const downOnBackdrop = useRef(false);

  useEffect(() => {
    setDraft(agent);
    setApiKey("");
    let alive = true;
    Promise.all([readAgentDoc(agent.id, "soul"), readAgentDoc(agent.id, "experience")])
      .then(([s, exp]) => {
        if (!alive) return;
        setSoul(s);
        setExperience(exp);
      })
      .catch(() => {
        if (!alive) return;
        setSoul("");
        setExperience("");
      });
    return () => {
      alive = false;
    };
  }, [agent.id]);

  useEffect(() => {
    astraeaProviders().then(setConfigured).catch(() => setConfigured([]));
  }, []);

  const set = <K extends keyof Agent>(key: K, value: Agent[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  // The provider options for the current backend, constrained to what astraea has keys for.
  const providerOptions = useMemo(() => {
    const all = PROVIDERS[draft.backend];
    if (!configured || configured.length === 0) return all; // loading / none → don't lock out
    const allowed = all.filter((p) => configured.includes(p));
    return allowed.length ? allowed : all;
  }, [draft.backend, configured]);

  // Keep the selected provider inside the allowed set (unless we're falling back to全量).
  useEffect(() => {
    if (!needsProvider(draft.backend)) return;
    if (configured && configured.length > 0 && !providerOptions.includes(draft.provider)) {
      set("provider", providerOptions[0]);
    }
  }, [providerOptions, draft.backend, draft.provider, configured]);

  function onUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => set("avatar", String(reader.result));
    reader.readAsDataURL(file);
  }

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/30 p-4"
      onMouseDown={(e) => (downOnBackdrop.current = e.target === e.currentTarget)}
      onClick={(e) => {
        if (e.target === e.currentTarget && downOnBackdrop.current) onClose();
      }}
    >
      <div
        className="flex max-h-[85vh] w-[460px] flex-col overflow-hidden rounded-2xl bg-cosmos-panel shadow-popup"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between border-b border-cosmos-line px-5 py-4">
          <div className="flex items-center gap-2">
            <Avatar avatar={draft.avatar} identity={draft.id} size={24} />
            <span className="text-sm font-semibold text-cosmos-ink">{draft.id}</span>
          </div>
          <button onClick={onClose} className="text-cosmos-muted hover:text-cosmos-ink" aria-label="关闭">
            ✕
          </button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* 头像画廊 + 上传 */}
          <div>
            <label className={LABEL}>头像</label>
            <div className="flex flex-wrap items-center gap-2">
              {GALLERY.map((icon, i) => {
                const id = `gallery:${i}`;
                const selected = draft.avatar === id;
                return (
                  <button
                    key={icon.id}
                    onClick={() => set("avatar", id)}
                    className={`overflow-hidden rounded-full border-2 transition ${
                      selected ? "border-cosmos-accent" : "border-transparent hover:border-cosmos-line"
                    }`}
                    title={icon.id}
                  >
                    <img src={icon.src} width={36} height={36} alt="" />
                  </button>
                );
              })}
              <button
                onClick={() => fileRef.current?.click()}
                className="grid h-9 w-9 place-items-center rounded-full border border-dashed border-cosmos-line text-cosmos-muted transition hover:text-cosmos-ink"
                title="上传自定义头像"
              >
                ＋
              </button>
              <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onUpload} />
            </div>
          </div>

          <div>
            <label className={LABEL}>名称</label>
            <input className={FIELD} value={draft.name} onChange={(e) => set("name", e.target.value)} />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Backend</label>
              <select
                className={FIELD}
                value={draft.backend}
                onChange={(e) => {
                  const backend = e.target.value as Backend;
                  set("backend", backend);
                  set("model", DEFAULT_MODELS[backend][0]);
                  // Backends with a house mark (claude-code/codex/astraea) default the avatar to
                  // it; hermes/raw-api have none of their own, so an existing custom avatar (if
                  // any) is left alone rather than reset to the hash fallback.
                  const brandAvatar = defaultAvatarForBackend(backend);
                  if (brandAvatar) set("avatar", brandAvatar);
                  if (needsProvider(backend)) {
                    const all = PROVIDERS[backend];
                    const allowed = configured?.length ? all.filter((p) => configured.includes(p)) : all;
                    set("provider", (allowed.length ? allowed : all)[0]);
                  }
                }}
              >
                {BACKENDS.map((b) => (
                  <option key={b} value={b}>
                    {b}
                    {WIRED_BACKENDS.includes(b) ? "" : " (未接入)"}
                  </option>
                ))}
              </select>
            </div>
            {needsProvider(draft.backend) && (
              <div>
                <label className={LABEL}>Provider</label>
                <select
                  className={FIELD}
                  value={draft.provider}
                  onChange={(e) => set("provider", e.target.value)}
                >
                  {providerOptions.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
                {configured?.length === 0 && (
                  <p className="mt-1 text-[10px] text-cosmos-muted">
                    ~/.astraea/.env 未检测到任何 provider，暂显示全部
                  </p>
                )}
              </div>
            )}
          </div>

          <div>
            <label className={LABEL}>Model</label>
            <input className={FIELD} list="adv-models" value={draft.model} onChange={(e) => set("model", e.target.value)} />
            <datalist id="adv-models">
              {DEFAULT_MODELS[draft.backend].map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </div>

          {needsProvider(draft.backend) && (
            <div>
              <label className={LABEL}>
                API Key {hasKey && <span className="text-cosmos-run">· 已保存</span>}
              </label>
              <input
                className={FIELD}
                type="password"
                value={apiKey}
                placeholder={hasKey ? "•••••••• (留空则不修改)" : "存入系统钥匙串"}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </div>
          )}

          <DocField
            label="SOUL.md · 角色 / 人设"
            value={soul}
            onChange={setSoul}
            editPlaceholder="定义这个 Agent 的角色、价值观、工作风格（会注入到它的系统提示，并用于组队分配角色）"
            emptyHint="还没有内容 —— 点 Edit 写下这个 Agent 的角色与人设。"
          />

          <DocField
            label="EXPERIENCE.md · 经历 / 简历"
            value={experience}
            onChange={setExperience}
            editPlaceholder="像一份简历：参与过的项目、学到的好行为模式、如何与队友良好协作、工作经验…"
            emptyHint="尚未生成 —— Agent 完成任务后会自动沉淀，你也可以点 Edit 手动补充。"
          />

          <div>
            <label className={LABEL}>记忆策略</label>
            <select className={FIELD} value={draft.memory} onChange={(e) => set("memory", e.target.value as MemoryStrategy)}>
              {MEMORY_STRATEGIES.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        </div>

        <footer className="flex gap-2 border-t border-cosmos-line px-5 py-4">
          <button
            onClick={async () => {
              // Persist config first (creates the agent folder), then the editable identity docs.
              // MEMORY.md (agent-owned) is never shown/written from here.
              onSave(draft, apiKey.length > 0 ? apiKey : null);
              try {
                await Promise.all([
                  writeAgentDoc(draft.id, "soul", soul),
                  writeAgentDoc(draft.id, "experience", experience),
                ]);
              } catch (e) {
                console.error("Failed to save agent docs:", e);
              }
              onClose();
            }}
            className="flex-1 rounded-lg bg-cosmos-accent py-2 text-sm font-semibold text-white transition hover:opacity-90"
          >
            保存
          </button>
          <button
            onClick={() => onDelete(draft.id)}
            className="rounded-lg border border-cosmos-line px-3 py-2 text-sm text-cosmos-error transition hover:bg-cosmos-error/5"
          >
            删除
          </button>
        </footer>
      </div>
    </div>
  );
}

// A markdown identity doc shown as a rendered file; click Edit to switch to a raw editor.
function DocField({
  label,
  value,
  onChange,
  editPlaceholder,
  emptyHint,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  editPlaceholder: string;
  emptyHint: string;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <label className={LABEL}>{label}</label>
        <button
          onClick={() => setEditing((e) => !e)}
          className="rounded-md border border-cosmos-line px-2 py-0.5 text-[11px] text-cosmos-muted transition hover:text-cosmos-ink"
        >
          {editing ? "完成" : "Edit"}
        </button>
      </div>
      {editing ? (
        <textarea
          autoFocus
          className={`${FIELD} h-40 resize-none font-mono text-xs`}
          placeholder={editPlaceholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <div className="max-h-48 min-h-[3rem] overflow-y-auto rounded-lg border border-cosmos-line bg-cosmos-bg/60 px-3 py-2 text-xs text-cosmos-ink">
          {value.trim() ? <Markdown text={value} /> : <span className="text-cosmos-muted">{emptyHint}</span>}
        </div>
      )}
    </div>
  );
}
