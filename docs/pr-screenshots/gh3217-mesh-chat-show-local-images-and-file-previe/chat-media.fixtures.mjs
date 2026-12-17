const now = Date.now();

export default {
  mesh_room_list: [
    {
      id: 'shots', at: now - 120_000, author: 'fix-terminal-blank', nodeId: 1, kind: 'node', event: 'transcript',
      text: 'Narrow layout fixed. Screenshot from my checkout:\n\n[after](docs/pr-screenshots/narrow/after.png)\n\n'
        + 'The change is in `src/components/Mesh/chat/ChatMedia.tsx:12`. The old shot `docs/pr-screenshots/narrow/before.png` was moved.',
    },
    {
      id: 'ask', at: now - 60_000, author: 'You', kind: 'user',
      text: 'Thanks. What does `scripts/run.ps1` do before I run it?',
    },
  ],
};
