import { useEffect, useMemo, useState } from "react";
import { isAuthError, listSavedPrompts, type SavedPrompt } from "../api";
import { BUILT_IN_PROMPTS, MESH_SETUP_PROMPT_ID, searchPrompts } from "../../lib/promptLibrary";
import { Sheet } from "../ui";

export function PromptPickerSheet({
  onPick,
  onClose,
  onAuthFailed,
}: {
  onPick: (prompt: SavedPrompt) => void;
  onClose: () => void;
  onAuthFailed?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [saved, setSaved] = useState<SavedPrompt[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    setSaved(null);
    setError(null);
    listSavedPrompts()
      .then((rows) => {
        if (active) setSaved(rows);
      })
      .catch((cause) => {
        if (!active) return;
        if (isAuthError(cause)) {
          onAuthFailed?.();
          return;
        }
        setSaved([]);
        setError((cause as Error).message);
      });
    return () => {
      active = false;
    };
  }, [reload, onAuthFailed]);

  const builtIns = useMemo(
    () => searchPrompts(BUILT_IN_PROMPTS.filter((prompt) => prompt.id !== MESH_SETUP_PROMPT_ID), query),
    [query],
  );
  const savedMatches = useMemo(() => searchPrompts(saved ?? [], query), [saved, query]);

  return (
    <Sheet onClose={onClose} testId="prompt-picker" label="Saved prompts">
      <h2 className="prompt-picker-title">Saved prompts</h2>
      <input
        className="field prompt-picker-search"
        type="search"
        aria-label="Search prompts"
        placeholder="Search prompts…"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {error && (
        <div className="inline-error" role="alert">
          {error}{" "}
          <button type="button" className="chip-btn" onClick={() => setReload((n) => n + 1)}>
            Retry
          </button>
        </div>
      )}
      {saved === null && <p className="field-hint">Loading saved prompts…</p>}
      {savedMatches.length > 0 && (
        <section aria-label="Your prompts" className="prompt-group">
          <h3>Your prompts</h3>
          {savedMatches.map((prompt) => (
            <button
              key={prompt.id}
              type="button"
              className="prompt-item"
              data-testid={`prompt-item-${prompt.id}`}
              onClick={() => onPick(prompt)}
            >
              <strong>{prompt.name}</strong>
              <small>{prompt.body}</small>
            </button>
          ))}
        </section>
      )}
      {builtIns.length > 0 && (
        <section aria-label="Built-in prompts" className="prompt-group">
          <h3>Built-in prompts</h3>
          {builtIns.map((prompt) => (
            <button
              key={prompt.id}
              type="button"
              className="prompt-item"
              data-testid={`prompt-item-${prompt.id}`}
              onClick={() => onPick(prompt)}
            >
              <strong>{prompt.name}</strong>
              <small>{prompt.body}</small>
            </button>
          ))}
        </section>
      )}
      {saved !== null && builtIns.length === 0 && savedMatches.length === 0 && (
        <p className="field-hint">No prompts match.</p>
      )}
      <div className="settings-actions prompt-picker-actions">
        <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
      </div>
    </Sheet>
  );
}
