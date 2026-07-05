// Chat Room — the human's control surface over a live run, docked inside Team Activity.
// You talk to the team by @mentioning agents:
//   • @idle-agent 去做 X          → pulls it in and gives it a task (a new canvas node)
//   • @idle-agent 一起做这个       → joins it to the current task
//   • @A 交接给 @writer           → hands the work off (new task depends on the upstream one)
//   • @busy-agent 进度如何          → queues the message AND posts back its live status
// The backend (chat-router) decides which of these applies from the agent's state + your words.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { orchestration, type ChatMessage, type ChatMention, type TeamChatSnapshot } from "../lib/orchestration";
import { Avatar } from "../lib/Avatar";

interface RosterAgent {
  id: string;
  name: string;
}

function fmt(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// Highlight @mentions; unknown names still render (just not accent-coloured).
// On "mine" bubbles the background is already cosmos-accent, so the usual accent-coloured
// mention text would sit invisibly on a same-colour background — use bold white there instead.
function renderBody(text: string, known: Set<string>, mine = false): ReactNode {
  return text.split(/(@[A-Za-z0-9_-]+)/g).map((part, i) => {
    if (part.startsWith("@") && known.has(part.slice(1))) {
      return (
        <span key={i} className={mine ? "font-bold text-white" : "font-semibold text-cosmos-accent"}>
          {part}
        </span>
      );
    }
    return <span key={i}>{part}</span>;
  });
}

export function ChatRoom({
  team,
  runId,
  agents,
  hideWorklog = false,
  busy = false,
  onDispatched,
  onBootstrap,
}: {
  // The Team whose Group Chat this is. Present → the message stream + send are team-scoped and work
  // with no active run (this is what fixes 发不出去). Null → fall back to the legacy run/bootstrap path.
  team: TeamChatSnapshot | null;
  runId: string | null;
  agents: RosterAgent[];
  // Hide the Worklog (system) lines — the agent activity feed that's only for the human.
  hideWorklog?: boolean;
  // The team's run has a task executing right now → show a live "正在执行…" indicator.
  busy?: boolean;
  // A Group Chat @request that dispatched a task returns its runId → attach the canvas to it.
  onDispatched?: (runId: string) => void;
  // Legacy empty-canvas path (no team): a bare @mention bootstraps a fresh run.
  onBootstrap: (body: string, mentions: ChatMention[]) => Promise<void>;
}) {
  // Who you can @mention: scoped to the focused team's members (Doc issue #1), plus "all" for
  // broadcast. Falls back to the whole roster only in the legacy no-team path.
  const mentionable = useMemo<RosterAgent[]>(() => {
    if (!team) return agents;
    const members = team.members.map((m) => ({ id: m.agentId, name: m.name }));
    return [{ id: "*", name: "all" }, ...members];
  }, [team, agents]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const since = useRef(0);
  // The optimistic echo currently in flight (if any), so ANY tick — the 1.5s poll or our own
  // send()'s eventual resolution, whichever notices the real persisted message first — can
  // retire it. Without this, a slow server round-trip (e.g. quick-reply LLM generation takes
  // seconds) lets the poll fetch the just-persisted real message before our own await returns,
  // and for a window both the optimistic bubble AND the real one render at once — "one send
  // shows two messages".
  const pendingOptimistic = useRef<{ seq: number; body: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const nameSet = useMemo(() => new Set(mentionable.map((a) => a.name)), [mentionable]);
  const nameToId = useMemo(() => new Map(mentionable.map((a) => [a.name, a.id])), [mentionable]);

  // The conversation key: a team (preferred — its transcript spans all runs) or a bare run.
  const convoKey = team?.id ?? runId ?? null;

  // Reset when the conversation on screen changes (team switch or run change).
  useEffect(() => {
    setMessages([]);
    since.current = 0;
  }, [convoKey]);

  // Poll the transcript incrementally, like the event dock. Team-scoped when a team is focused
  // (so it shows every run's lines + run-less chat), else the single run's transcript.
  useEffect(() => {
    if (!convoKey) return;
    let alive = true;
    const tick = async () => {
      try {
        const next = team
          ? await orchestration.teamChat(team.id, since.current)
          : await orchestration.chatMessages(runId!, since.current);
        if (!alive) return;
        // Dedup by seq — a poll can race the send's optimistic merge and re-deliver the same rows.
        // If this batch contains the real echo of our own in-flight optimistic bubble (same
        // author/body), retire the optimistic one in the SAME update so they never render
        // side by side.
        if (next.length > 0) {
          const pending = pendingOptimistic.current;
          const removeSeq =
            pending && next.some((m) => m.kind === "user" && m.author === "you" && m.body === pending.body)
              ? pending.seq
              : undefined;
          mergeProduced(next, removeSeq);
        }
        setError(null);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void tick();
    const timer = setInterval(tick, 1500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [convoKey, team, runId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  // --- @mention autocomplete ---------------------------------------------------------------
  // Suggest whenever the word immediately before the caret is a partial "@token".
  const [caret, setCaret] = useState(0);
  const mentionQuery = useMemo(() => {
    const before = draft.slice(0, caret);
    const m = before.match(/@([A-Za-z0-9_-]*)$/);
    return m ? m[1] : null;
  }, [draft, caret]);
  const suggestions = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return mentionable.filter((a) => a.name.toLowerCase().startsWith(q)).slice(0, 6);
  }, [mentionQuery, mentionable]);
  // Keyboard highlight index for the @mention popup (↑/↓ to move, Enter/Tab to pick).
  const [sugIndex, setSugIndex] = useState(0);
  useEffect(() => setSugIndex(0), [mentionQuery]);

  // A no-@ line is fine when a team (→ default to Leader) or a run is in play. It's only blocked in
  // the legacy no-team/no-run bootstrap path, where it must @ someone. Surface that as a disabled
  // send + inline hint so it never silently refuses.
  const draftHasMention = useMemo(() => resolveMentions(draft).length > 0, [draft, agents]);
  const blockedNoMention = !team && !runId && draft.trim().length > 0 && !draftHasMention;

  function pickSuggestion(name: string) {
    const before = draft.slice(0, caret).replace(/@([A-Za-z0-9_-]*)$/, `@${name} `);
    const next = before + draft.slice(caret);
    setDraft(next);
    setCaret(before.length);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(before.length, before.length);
      }
    });
  }

  // Resolve @name tokens in the draft to agentIds — scoped to the team's members (so you can only
  // @ teammates), plus @all → the broadcast sentinel "*".
  function resolveMentions(body: string): ChatMention[] {
    const seen = new Set<string>();
    const out: ChatMention[] = [];
    for (const m of body.matchAll(/@([A-Za-z0-9_-]+)/g)) {
      const name = m[1];
      if (seen.has(name)) continue;
      seen.add(name);
      const agent = mentionable.find((a) => a.name === name);
      if (agent) out.push({ name, agentId: agent.id });
    }
    return out;
  }

  // `removeSeq` drops a since-superseded optimistic echo (see below) before merging the real
  // messages the server produced, so the user's line never visibly "flickers" or duplicates.
  function mergeProduced(produced: ChatMessage[], removeSeq?: number) {
    setMessages((prev) => {
      const base = removeSeq !== undefined ? prev.filter((p) => p.seq !== removeSeq) : prev;
      const known = new Set(base.map((p) => p.seq));
      const merged = [...base, ...produced.filter((p) => !known.has(p.seq))];
      const last = merged[merged.length - 1];
      if (last) since.current = Math.max(since.current, last.seq);
      return merged;
    });
  }

  async function send() {
    const body = draft.trim();
    if (!body || sending) return;
    const mentions = resolveMentions(body);

    // Team Group Chat is ALWAYS routed through sendTeamChat (even with an active run): it's the one
    // place that decides chat-vs-task, builds collaboration chains, and grows the live run. Routing
    // an active run back through sendChat here was the bug where "@A 写诗 然后给 @B 评价" lost its
    // handoff and "你好" got treated as a task.
    if (team) {
      // Echo the line immediately — the request can include a real LLM round-trip server-side
      // (quick-reply generation), which takes seconds; the input shouldn't feel like it lagged.
      const optimisticSeq = -Date.now();
      pendingOptimistic.current = { seq: optimisticSeq, body };
      setMessages((prev) => [
        ...prev,
        { seq: optimisticSeq, id: `optimistic-${optimisticSeq}`, teamId: team.id, runId: "", author: "you", mentions, body, kind: "user", createdAt: Date.now() },
      ]);
      setDraft("");
      setCaret(0);
      setSending(true);
      setError(null);
      try {
        const res = await orchestration.sendTeamChat(team, body, mentions);
        mergeProduced(res.messages, optimisticSeq);
        if (res.runId) onDispatched?.(res.runId); // a task was dispatched → attach the canvas
      } catch (e) {
        setMessages((prev) => prev.filter((m) => m.seq !== optimisticSeq));
        setDraft(body);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSending(false);
        pendingOptimistic.current = null;
      }
      return;
    }

    // Legacy empty-canvas bootstrap (no team, no run): a bare @mention starts a run.
    if (!runId) {
      if (mentions.length === 0) {
        setError("先 @ 画布上的一个 agent 再发送");
        return;
      }
      setSending(true);
      setError(null);
      try {
        await onBootstrap(body, mentions);
        setDraft("");
        setCaret(0);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSending(false);
      }
      return;
    }

    const optimisticSeq = -Date.now();
    pendingOptimistic.current = { seq: optimisticSeq, body };
    setMessages((prev) => [
      ...prev,
      { seq: optimisticSeq, id: `optimistic-${optimisticSeq}`, teamId: "", runId, author: "you", mentions, body, kind: "user", createdAt: Date.now() },
    ]);
    setDraft("");
    setCaret(0);
    setSending(true);
    setError(null);
    try {
      mergeProduced(await orchestration.sendChat(runId, body, mentions), optimisticSeq);
    } catch (e) {
      setMessages((prev) => prev.filter((m) => m.seq !== optimisticSeq));
      setDraft(body);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
      pendingOptimistic.current = null;
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (suggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSugIndex((i) => (i + 1) % suggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSugIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && mentionQuery !== null)) {
        e.preventDefault();
        pickSuggestion(suggestions[Math.min(sugIndex, suggestions.length - 1)].name);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-2"
      >
        {!team && !runId ? (
          <p className="text-xs leading-relaxed text-cosmos-muted">
            还没有选中队伍 —— 在「Teams」里建一个队并打开它的 Group Chat，就能随时发消息。
          </p>
        ) : messages.length === 0 ? (
          <p className="text-xs leading-relaxed text-cosmos-muted">
            {team ? (
              <>
                和「{team.name}」的群聊 —— <span className="font-semibold text-cosmos-accent">@某成员</span> 派活/交接，
                <span className="font-semibold text-cosmos-accent"> @all</span> 广播，不 @ 默认发给队长。
              </>
            ) : (
              "还没有消息 —— 试试「@某个队员 帮我做…」或「@某队员 交接给 @另一个队员」。"
            )}
          </p>
        ) : (
          <ul className="space-y-2">
            {messages
              .filter((m) => !(hideWorklog && m.kind === "system"))
              .map((m) => (
                <ChatLine key={m.seq} m={m} known={nameSet} nameToId={nameToId} />
              ))}
          </ul>
        )}
      </div>

      {busy && (
        <div className="flex items-center gap-2 border-t border-cosmos-line/60 px-4 py-1.5 text-[11px] text-cosmos-run">
          <span className="relative flex h-2 w-2 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cosmos-run opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-cosmos-run" />
          </span>
          <span>队伍正在执行任务</span>
          <span className="cosmos-dots" />
        </div>
      )}

      <div className="relative border-t border-cosmos-line px-3 py-2">
        {suggestions.length > 0 && (
          <ul className="absolute bottom-full left-3 mb-1 w-48 overflow-hidden rounded-lg border border-cosmos-line bg-cosmos-panel shadow-popup">
            {suggestions.map((a, i) => (
              <li key={a.id}>
                <button
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickSuggestion(a.name);
                  }}
                  onMouseEnter={() => setSugIndex(i)}
                  className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs ${
                    i === sugIndex ? "bg-cosmos-accent/15" : "hover:bg-cosmos-surface"
                  }`}
                >
                  <span className="font-semibold text-cosmos-accent">@{a.name}</span>
                  {a.id === "*" && <span className="text-[10px] text-cosmos-muted">广播给全队</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            value={draft}
            rows={1}
            onChange={(e) => {
              setDraft(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
            }}
            onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onClick={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={onKeyDown}
            placeholder={
              team
                ? `发消息给「${team.name}」… @成员 / @all / 不@发给队长（Enter 发送）`
                : runId
                  ? "@队员 派活 / 交接 / 问进度… （Enter 发送，Shift+Enter 换行）"
                  : "@某个 agent 直接派活…（Enter 发送）"
            }
            className="max-h-28 min-h-[36px] flex-1 resize-none rounded-lg border border-cosmos-line bg-cosmos-surface px-3 py-2 text-xs text-cosmos-ink outline-none transition focus:border-cosmos-accent disabled:cursor-not-allowed disabled:opacity-50"
          />
          <button
            onClick={() => void send()}
            disabled={sending || !draft.trim() || blockedNoMention}
            className="shrink-0 rounded-lg bg-cosmos-accent px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            发送
          </button>
        </div>
        {blockedNoMention && (
          <p className="mt-1 text-[10px] text-cosmos-muted">
            · 当前没有进行中的任务，需要 <span className="font-semibold text-cosmos-accent">@某个 agent</span> 才能发送并派活
          </p>
        )}
        {error && <p className="mt-1 text-[10px] text-cosmos-wait">· {error}</p>}
      </div>
    </div>
  );
}

function ChatLine({
  m,
  known,
  nameToId,
}: {
  m: ChatMessage;
  known: Set<string>;
  nameToId: Map<string, string>;
}) {
  // Worklog (Doc §E): the Orchestrator's narration of what agents are doing — a compact, dim,
  // human-only line (teammates never perceive it).
  if (m.kind === "system") {
    return (
      <li className="flex items-baseline gap-2 py-0.5 pl-1 text-[11px] leading-5 text-cosmos-muted">
        <span className="shrink-0 text-cosmos-muted/50">◦</span>
        <span className="min-w-0">{renderBody(m.body, known)}</span>
      </li>
    );
  }
  const mine = m.kind === "user";
  const isBroadcast = /@all\b/i.test(m.body);
  return (
    <li className={`flex w-full gap-2 ${mine ? "flex-row-reverse" : "flex-row"}`}>
      {!mine && (
        <Avatar avatar={undefined} identity={nameToId.get(m.author) ?? m.author} size={26} className="mt-4 shrink-0" />
      )}
      <div className={`flex min-w-0 max-w-[78%] flex-col ${mine ? "items-end" : "items-start"}`}>
        <div className="mb-0.5 flex items-baseline gap-1.5">
          <span className="text-[11px] font-semibold text-cosmos-ink">{mine ? "你" : m.author}</span>
          {isBroadcast && (
            <span className="rounded-full bg-cosmos-lilac/20 px-1.5 text-[9px] font-semibold text-cosmos-lilac">
              📢 广播
            </span>
          )}
          <span className="text-[10px] text-cosmos-muted">{fmt(m.createdAt)}</span>
        </div>
        <div
          className={`whitespace-pre-wrap break-words rounded-2xl px-3 py-1.5 text-xs leading-5 ${
            mine ? "bg-cosmos-accent text-white" : "border border-cosmos-line bg-cosmos-surface text-cosmos-ink"
          }`}
        >
          {renderBody(m.body, known, mine)}
        </div>
      </div>
    </li>
  );
}
