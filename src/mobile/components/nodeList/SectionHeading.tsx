import type { ReactNode } from "react";

/**
 * A list section's heading. `color` tints the text for the attention
 * sections; `swatch` puts a mesh's own colour beside a neutral name, which is
 * how the desktop sidebar identifies a mesh. `children` after the name are
 * the section's actions.
 */
export function SectionHeading({
  children,
  color,
  swatch,
  actions,
}: {
  children: ReactNode;
  color?: string;
  swatch?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="section-heading">
      {swatch && <span className="section-swatch" data-testid="mesh-swatch" aria-hidden="true" style={{ background: swatch }} />}
      <h2 className="section-title" style={color ? { color } : undefined}>
        {children}
      </h2>
      {actions}
    </div>
  );
}
