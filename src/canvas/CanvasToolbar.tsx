// Bottom-centre floating toolbar (doc 07 §3). Selection vs Hand for now; the tool
// drives pan / drag / selection behaviour on the canvas.
export type CanvasTool = "select" | "hand";

export function CanvasToolbar({
  tool,
  onTool,
  hint,
}: {
  tool: CanvasTool;
  onTool: (t: CanvasTool) => void;
  hint?: string;
}) {
  return (
    <div className="pointer-events-auto absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-xl border border-cosmos-line bg-cosmos-panel p-1 shadow-popup">
      {(["select", "hand"] as const).map((t) => (
        <button
          key={t}
          onClick={() => onTool(t)}
          className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
            tool === t ? "bg-cosmos-accent text-white shadow-glow" : "text-cosmos-muted hover:bg-cosmos-surface hover:text-cosmos-ink"
          }`}
          title={t === "select" ? "选择 (V)" : "平移 (H)"}
        >
          {t === "select" ? "选择" : "平移"}
        </button>
      ))}
      {hint && <span className="px-2 text-[10px] text-cosmos-muted">{hint}</span>}
    </div>
  );
}
