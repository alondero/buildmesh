import type { ReactNode } from "react";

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
