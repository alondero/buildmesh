import { useRef, useState } from 'react';
import { Modal, ModalCloseButton } from '../shared/Modal';
import { MeshColorPicker } from './MeshColorPicker';
import { useMeshStore } from '../../stores/meshStore';
import { formatError } from '../../lib/errorUtils';

interface MeshRecolorModalProps {
  meshId: number;
  meshName: string;
  /** The mesh's current display hex (resolved colour, palette or custom). */
  currentColor: string;
  onClose: () => void;
}

/**
 * The sidebar swatch's "recolour" popover — the same colour picker as the
 * New-mesh modal, reused so creation and later editing stay visually
 * identical. Persists the chosen hex via `updateMeshColor` on Save.
 */
export function MeshRecolorModal({ meshId, meshName, currentColor, onClose }: MeshRecolorModalProps) {
  const updateMeshColor = useMeshStore((s) => s.updateMeshColor);
  const [color, setColor] = useState(currentColor);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await updateMeshColor(meshId, color);
      onClose();
    } catch (cause) {
      setError(formatError(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      onClose={() => { if (!saving) onClose(); }}
      labelledBy="mesh-recolor-title"
      maxWidth="max-w-xs"
      defaultFocusRef={saveButtonRef}
    >
      <div className="flex items-start justify-between mb-4">
        <h2 id="mesh-recolor-title" className="text-meta font-semibold text-text-primary truncate">
          Colour for {meshName}
        </h2>
        <ModalCloseButton onClose={onClose} />
      </div>

      <fieldset disabled={saving} className="mb-5">
        <MeshColorPicker value={color} onChange={setColor} />
      </fieldset>

      {error && <p role="alert" className="mb-3 break-words text-micro text-status-error">{error}</p>}

      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          disabled={saving}
          className="px-3 py-1.5 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
        >
          Cancel
        </button>
        <button
          ref={saveButtonRef}
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="px-3 py-1.5 text-micro font-medium border border-transparent bg-accent-cyan/80 text-on-accent-cyan hover:bg-accent-cyan active:bg-accent-blue disabled:bg-bg-card-hover disabled:text-text-muted rounded-md transition-colors"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}
