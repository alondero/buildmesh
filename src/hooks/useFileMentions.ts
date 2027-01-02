import { useEffect, useState } from 'react';
import { fileMentionAt, insertAt } from '../lib/uplink';

const SEARCH_DELAY_MS = 120;
const NONE: string[] = [];

export interface FileMentions {
  files: string[];
  pick: (file: string) => { text: string; caret: number } | null;
  dismiss: () => void;
}

export function useFileMentions(
  nodeId: number, draft: string, caret: number, enabled: boolean,
  find: (nodeId: number, query: string) => Promise<string[]>,
): FileMentions {
  const [found, setFound] = useState<string[]>(NONE);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const mention = enabled ? fileMentionAt(draft, caret) : null;
  const query = mention?.query ?? null;
  useEffect(() => {
    if (query === null) { setDismissed(null); setFound(NONE); return; }
    let active = true;
    const settle = (files: string[]) => { if (active) setFound(files); };
    const timer = setTimeout(() => { find(nodeId, query).then(settle).catch(() => settle(NONE)); }, SEARCH_DELAY_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [nodeId, query, find]);
  return {
    files: mention && mention.start !== dismissed ? found : NONE,
    pick: file => {
      if (!mention) return null;
      setDismissed(mention.start);
      return insertAt(draft, mention.start, caret, `@${file}`);
    },
    dismiss: () => { if (mention) setDismissed(mention.start); },
  };
}
