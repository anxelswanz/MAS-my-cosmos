// MyCosmos brand mark (Doc §01 标志概念): a glowing Orchestrator core, the tilted
// Workflow orbit, and Agent star-nodes riding it. Rendered inline so it inherits
// crisp scaling and can pulse. Below 24px the guideline calls for a compact form —
// `compact` drops the secondary nodes and outer glow to protect legibility.
export function Logo({ size = 28, compact = false }: { size?: number; compact?: boolean }) {
  const uid = compact ? "c" : "f";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 120"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      style={{ display: "block", flex: "none" }}
    >
      <defs>
        <radialGradient id={`core-${uid}`} cx="36%" cy="32%" r="80%">
          <stop offset="0%" stopColor="#c8b9ff" />
          <stop offset="42%" stopColor="#7c5cff" />
          <stop offset="100%" stopColor="#47299f" />
        </radialGradient>
        <radialGradient id={`glow-${uid}`}>
          <stop offset="0%" stopColor="#7c5cff" stopOpacity="0.55" />
          <stop offset="100%" stopColor="#7c5cff" stopOpacity="0" />
        </radialGradient>
      </defs>
      {!compact && <circle cx="60" cy="60" r="55" fill={`url(#glow-${uid})`} />}
      <g transform="rotate(-28 60 60)">
        <ellipse cx="60" cy="60" rx="46" ry="18" stroke="#7c5cff" strokeWidth="2.4" />
        <circle cx="106" cy="60" r="5.6" fill="#f2f0ff" />
        <circle cx="24.8" cy="71.6" r="4.3" fill="#5fd0ff" />
        {!compact && <circle cx="44.3" cy="43.1" r="3.6" fill="#c3b0ff" />}
      </g>
      <circle cx="60" cy="60" r="14" fill={`url(#core-${uid})`} />
      <circle cx="60" cy="60" r="14" stroke="rgba(255,255,255,.28)" strokeWidth="1" />
      <circle cx="55" cy="55" r="3.8" fill="rgba(255,255,255,.5)" />
      {!compact && (
        <path
          d="M97 20 l1.9 4.5 4.5 1.9 -4.5 1.9 -1.9 4.5 -1.9-4.5 -4.5-1.9 4.5-1.9 z"
          fill="#f2f0ff"
          opacity=".9"
        />
      )}
    </svg>
  );
}

// Locked wordmark (Doc §06 文字组合锁定): "My" in muted lilac, "Cosmos" in starlight,
// set in the display face with tight tracking.
export function Wordmark({ className = "" }: { className?: string }) {
  return (
    <span
      className={`font-display font-semibold tracking-tight leading-none ${className}`}
      style={{ letterSpacing: "-0.01em" }}
    >
      <span className="text-cosmos-lilac">My</span>
      <span className="text-cosmos-ink">Cosmos</span>
    </span>
  );
}
