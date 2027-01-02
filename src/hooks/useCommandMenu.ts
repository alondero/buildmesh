import { useEffect, useState } from 'react';
import { commandHint, commandMentionAt, insertAt, isCloseMatch, matchingCommands } from '../lib/uplink';
import { newPanel, useUplinkStore } from '../stores/uplinkStore';
import type { HarnessCommand } from '../types/generated/HarnessCommand';
import type { HarnessCommands } from '../types/generated/HarnessCommands';
import type { UplinkEntry } from '../types/generated/UplinkEntry';

const NONE: HarnessCommand[] = [];

export interface CommandMenu {
  open: boolean;
  matches: HarnessCommand[];
  grouped: boolean;
  reading: boolean;
  offersTerminal: boolean;
  preselects: boolean;
  bare: boolean;
  hint: string | null;
  pick: (command: HarnessCommand) => { text: string; caret: number } | null;
  isTyped: (command: HarnessCommand) => boolean;
  openInTerminal: () => { text: string; caret: number; keys: string } | null;
  dismiss: () => void;
}

export function useCommandMenu(
  nodeId: number, draft: string, caret: number, enabled: boolean, entries: readonly UplinkEntry[],
  load: (nodeId: number) => Promise<HarnessCommands>,
): CommandMenu {
  const held = useUplinkStore(s => s.commands[nodeId]);
  const holdCommands = useUplinkStore(s => s.holdCommands);
  const showPanel = useUplinkStore(s => s.showPanel);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [failedNode, setFailedNode] = useState<number | null>(null);
  const mention = enabled ? commandMentionAt(draft, caret) : null;
  const mentioned = mention !== null;
  const known = held !== undefined;
  useEffect(() => {
    if (!enabled || (known && !mentioned)) return;
    let active = true;
    load(nodeId).then(
      commands => { if (active) { setFailedNode(null); holdCommands(nodeId, commands); } },
      () => { if (active) setFailedNode(nodeId); },
    );
    return () => { active = false; };
  }, [nodeId, enabled, mentioned, known, load, holdCommands]);
  useEffect(() => { if (!mentioned) setDismissed(null); }, [mentioned]);

  const commands = held?.commands ?? NONE;
  const shown = mention && mention.start !== dismissed ? mention : null;
  const matches = shown ? matchingCommands(commands, shown) : NONE;
  const reading = shown !== null && !held && failedNode !== nodeId;
  const offersTerminal = !!held?.menu_keys && !!shown?.opening && !shown.skillsOnly && (matches.length > 0 || !shown.query);
  return {
    open: matches.length > 0 || offersTerminal || reading,
    matches,
    grouped: shown?.query === '',
    reading,
    offersTerminal,
    preselects: !!shown && (shown.query === '' || (matches.length > 0 && isCloseMatch(matches[0], shown))),
    bare: shown?.query === '',
    hint: commandHint(draft, commands),
    pick: command => {
      if (!mention) return null;
      setDismissed(mention.start);
      return insertAt(draft, mention.start, caret, command.insert);
    },
    isTyped: command => !!mention?.opening && draft.trim() === draft.slice(mention.start, caret)
      && [command.insert, ...command.aliases.map(alias => command.insert[0] + alias)].includes(draft.slice(mention.start, caret)),
    openInTerminal: () => {
      if (!mention || !held) return null;
      showPanel(nodeId, newPanel(nodeId, null, entries));
      return { text: draft.slice(0, mention.start) + draft.slice(caret), caret: mention.start, keys: held.menu_keys };
    },
    dismiss: () => { if (mention) setDismissed(mention.start); },
  };
}
