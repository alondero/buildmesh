export function MeshFocusBanner({
  name,
  onClear,
}: {
  name?: string;
  onClear?: () => void;
}) {
  return (
    <div className="mesh-focus-banner" data-testid="mesh-focus-banner">
      <span>Showing {name ?? "the selected mesh"}</span>
      {onClear && (
        <button className="chip-btn" onClick={onClear}>Show all meshes</button>
      )}
    </div>
  );
}
