import { StatusGlyphCore } from "../../components/shared/NodeStatusGlyph";
import type { StatusGlyphShape } from "../../lib/status";

/**
 * A node's status mark on the phone: the same shape the desktop sidebar and
 * card draw for that status, in the same colour. Shape carries the state, so
 * the mark reads without colour; the row still names the status in words, and
 * the mark itself is decorative to a screen reader.
 */
export function StatusGlyph({ shape, hex, size = 22 }: { shape: StatusGlyphShape; hex: string; size?: number }) {
  return (
    <svg
      data-testid="status-glyph"
      data-shape={shape}
      width={size}
      height={size}
      viewBox="5 5 14 14"
      aria-hidden="true"
      focusable="false"
      style={{ color: hex, flexShrink: 0 }}
    >
      <StatusGlyphCore shape={shape} className="" />
    </svg>
  );
}
