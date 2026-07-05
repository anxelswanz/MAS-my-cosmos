// In-app artifact preview. Reads a produced file (e.g. a .md) from the run's workspace via
// a path-guarded Rust command and shows its content. Plain-text render (monospace) — enough
// to read a .md draft without leaving the app; rich markdown rendering can come later.
import { useEffect, useState } from "react";
import { readArtifact } from "../lib/api";

interface Props {
  team: string;
  workspaceDir: string | null;
  path: string;
  onClose: () => void;
}

export function ArtifactViewer({ team, workspaceDir, path, onClose }: Props) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    readArtifact(team, workspaceDir, path)
      .then((c) => alive && setContent(c))
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => { alive = false; };
  }, [team, workspaceDir, path]);

  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/40 p-6" onClick={onClose}>
      <div
        className="flex max-h-[85vh] w-[720px] max-w-full flex-col overflow-hidden rounded-2xl bg-cosmos-panel shadow-popup"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between border-b border-cosmos-line px-5 py-3">
          <span className="truncate font-mono text-sm text-cosmos-ink">📄 {path}</span>
          <button onClick={onClose} className="text-cosmos-muted hover:text-cosmos-ink" aria-label="关闭">✕</button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
          {error ? (
            <p className="text-xs text-cosmos-error">⚠ {error}</p>
          ) : content === null ? (
            <p className="text-xs text-cosmos-muted">加载中…</p>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-5 text-cosmos-ink">
              {content}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
