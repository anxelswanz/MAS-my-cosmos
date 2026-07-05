// Tiny dependency-free Markdown renderer — just enough for agent identity docs (SOUL.md /
// EXPERIENCE.md): headings, bold/italic/inline-code, links, ordered/unordered lists, code
// fences and horizontal rules. Content is the user's own local files, so we don't guard against
// XSS (no dangerouslySetInnerHTML anyway — everything is real React nodes).
import type { ReactNode } from "react";

// Inline spans: `code`, **bold**, *italic*, [text](url). First match wins, left to right.
const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(\[[^\]]+\]\([^)]+\))/g;

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (let m = INLINE.exec(text); m; m = INLINE.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("`")) {
      out.push(
        <code key={key++} className="rounded bg-cosmos-line/40 px-1 py-0.5 font-mono text-[11px]">
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith("**")) {
      out.push(<strong key={key++}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("*")) {
      out.push(<em key={key++}>{tok.slice(1, -1)}</em>);
    } else {
      const link = /\[([^\]]+)\]\(([^)]+)\)/.exec(tok);
      if (link) {
        out.push(
          <a key={key++} href={link[2]} target="_blank" rel="noreferrer" className="text-cosmos-accent underline">
            {link[1]}
          </a>,
        );
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const LIST_ITEM = /^\s*([-*]|\d+\.)\s+/;
const BLOCK_START = /^(#{1,6}\s|```|\s*([-*]|\d+\.)\s)/;

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block.
    if (line.trim().startsWith("```")) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) buf.push(lines[i++]);
      i++; // skip closing fence
      blocks.push(
        <pre key={key++} className="overflow-x-auto rounded-lg bg-cosmos-line/30 p-2 font-mono text-[11px] leading-5">
          <code>{buf.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Heading.
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      const size = level <= 1 ? "text-sm font-bold" : level === 2 ? "text-[13px] font-semibold" : "text-xs font-semibold";
      blocks.push(
        <p key={key++} className={`${size} text-cosmos-ink`}>
          {renderInline(h[2])}
        </p>,
      );
      i++;
      continue;
    }

    // Horizontal rule.
    if (/^\s*([-*_])\1\1+\s*$/.test(line)) {
      blocks.push(<hr key={key++} className="border-cosmos-line" />);
      i++;
      continue;
    }

    // List (consecutive items; ordered iff the first item is `N.`).
    if (LIST_ITEM.test(line)) {
      const items: string[] = [];
      const ordered = /^\s*\d+\./.test(line);
      while (i < lines.length && LIST_ITEM.test(lines[i])) items.push(lines[i++].replace(LIST_ITEM, ""));
      const li = items.map((it, n) => <li key={n}>{renderInline(it)}</li>);
      blocks.push(
        ordered ? (
          <ol key={key++} className="list-decimal space-y-0.5 pl-5">
            {li}
          </ol>
        ) : (
          <ul key={key++} className="list-disc space-y-0.5 pl-5">
            {li}
          </ul>
        ),
      );
      continue;
    }

    // Blank line.
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Paragraph: gather until a blank line or the start of another block.
    const buf: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() !== "" && !BLOCK_START.test(lines[i])) buf.push(lines[i++]);
    blocks.push(<p key={key++}>{renderInline(buf.join(" "))}</p>);
  }

  return <div className="space-y-2 leading-5">{blocks}</div>;
}
