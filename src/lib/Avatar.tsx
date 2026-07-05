// Avatar system (redesign spec): NO emoji. An agent's avatar comes from a built-in
// gallery or a user upload; if unset, one is deterministically assigned from the
// gallery by hashing the agent identity. Everything resolves to an <img> src.
//
// The gallery glyphs below are neutral placeholders — swap in the real icon set later
// (that's the {feature}, shared with astraea). The mechanism does not change.

// Cosmic disc palette — violet / lilac / cyan family so agent avatars read as
// star-nodes on the deep-space canvas (Doc §03).
const PALETTE = [
  "#7C5CFF", "#5FD0FF", "#A58CFF", "#6E7BFF",
  "#8B6CF0", "#4FB8E8", "#9C7BFF", "#5E86FF",
];

// Each glyph is drawn white on a soft tinted disc (viewBox 0 0 40 40).
const GLYPHS = [
  '<circle cx="20" cy="20" r="8"/>',
  '<rect x="12" y="12" width="16" height="16" rx="3"/>',
  '<polygon points="20,11 29,28 11,28"/>',
  '<polygon points="20,10 30,20 20,30 10,20"/>',
  '<path d="M17 11h6v6h6v6h-6v6h-6v-6h-6v-6h6z"/>',
  '<circle cx="20" cy="20" r="9" fill="none" stroke="#fff" stroke-width="4"/>',
  '<g><rect x="11" y="20" width="4" height="9"/><rect x="18" y="14" width="4" height="15"/><rect x="25" y="17" width="4" height="12"/></g>',
  '<g><circle cx="15" cy="15" r="2.5"/><circle cx="25" cy="15" r="2.5"/><circle cx="15" cy="25" r="2.5"/><circle cx="25" cy="25" r="2.5"/></g>',
];

function svg(index: number): string {
  const bg = PALETTE[index % PALETTE.length];
  const glyph = GLYPHS[index % GLYPHS.length];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="${bg}"/><g fill="#fff">${glyph}</g></svg>`;
}

function toDataUrl(svgStr: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svgStr)}`;
}

export interface GalleryIcon {
  id: string; // e.g. "gallery:3"
  src: string;
}

export const GALLERY: GalleryIcon[] = GLYPHS.map((_, i) => ({
  id: `gallery:${i}`,
  src: toDataUrl(svg(i)),
}));

/** Deterministic gallery index from an agent identity (hash fallback). */
function hashIndex(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return Math.abs(h) % GALLERY.length;
}

/**
 * Resolve an agent's stored `avatar` field to a renderable <img> src.
 * - "data:..."     → user upload, used as-is
 * - "gallery:<n>"  → picked gallery icon
 * - "" / unknown   → deterministic gallery fallback from the identity
 */
export function resolveAvatarSrc(avatar: string | undefined, identity: string): string {
  if (avatar?.startsWith("data:")) return avatar;
  if (avatar?.startsWith("gallery:")) {
    const n = Number(avatar.slice("gallery:".length));
    if (Number.isInteger(n) && n >= 0 && n < GALLERY.length) return GALLERY[n].src;
  }
  return GALLERY[hashIndex(identity)].src;
}

/** Shared round avatar renderer. */
export function Avatar({
  avatar,
  identity,
  size = 40,
  className = "",
}: {
  avatar: string | undefined;
  identity: string;
  size?: number;
  className?: string;
}) {
  return (
    <img
      src={resolveAvatarSrc(avatar, identity)}
      alt=""
      width={size}
      height={size}
      draggable={false}
      className={`rounded-full object-cover ${className}`}
      style={{ width: size, height: size }}
    />
  );
}
