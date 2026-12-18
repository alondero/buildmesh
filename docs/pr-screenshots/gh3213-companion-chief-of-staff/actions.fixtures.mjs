const now = Date.now();
const body = 'The `retention_keeps_the_newest_snapshots` test fails with PermissionDenied when the suite runs under load.\n\n'
  + '- Passes alone 15 of 15 times\n- Seen in 3 verify runs today (nodes fix-terminal-blank and diff-panel-refactor)\n\n'
  + 'Proposed fix: give the test its own directory instead of the shared system Temp.';

export default {
  mesh_room_post: { changed: false, dropped: [] },
  companion_get_active_task: {
    id: 'task-live', generation: 3, revision: 5, mesh_id: 1, status: 'confirming', steps: ['Running create github issue'],
    prompt: 'create an issue for the flaky retention test', confirmation: 'Create a GitHub issue in alondero/buildmesh',
    response: null, error: null, navigation: null,
  },
  mesh_room_list: [
    { id: 'prompt/task-a', at: now - 600_000, author: 'You', kind: 'user', recipient: 'Companion', text: 'tell fix-terminal-blank and diff-panel-refactor to rebase and re-run' },
    {
      id: 'action/task-a/2', at: now - 590_000, author: 'Companion', kind: 'assistant', text: 'Partly done: Send a message to 2 nodes',
      action: {
        kind: 'message_nodes', state: 'partial', taskId: 'task-a', summary: 'Send a message to 2 nodes',
        fields: [{ label: 'Recipients', value: 'fix-terminal-blank, diff-panel-refactor' }, { label: 'Message', value: 'Rebase onto main and re-run verify.' }],
        results: [{ label: 'fix-terminal-blank', nodeId: 1 }, { label: 'diff-panel-refactor', nodeId: 2, error: 'The agent is not running.' }],
      },
    },
    { id: 'prompt/task-b', at: now - 400_000, author: 'You', kind: 'user', recipient: 'Companion', text: 'comment on 3213 that the card design is in review' },
    {
      id: 'action/task-b/1', at: now - 390_000, author: 'Companion', kind: 'assistant', text: 'Done: Comment on issue #3213 in alondero/buildmesh',
      action: {
        kind: 'comment_issue', state: 'succeeded', taskId: 'task-b', summary: 'Comment on issue #3213 in alondero/buildmesh',
        fields: [{ label: 'Comment', value: 'The action card design is in review.' }],
        results: [{ label: 'Comment on issue #3213', url: 'https://github.com/alondero/buildmesh/issues/3213#issuecomment-1' }],
      },
    },
    {
      id: 'action/task-c/1', at: now - 300_000, author: 'Companion', kind: 'assistant', text: 'Cancelled, nothing was done: Stop 1 node',
      action: {
        kind: 'stop_nodes', state: 'cancelled', taskId: 'task-c', summary: 'Stop 1 node',
        fields: [{ label: 'Nodes', value: '2: diff-panel-refactor (F:/src/buildmesh)' }, { label: 'Worktrees', value: 'Retain worktrees and files.' }], results: [],
      },
    },
    {
      id: 'action/task-d/1', at: now - 200_000, author: 'Companion', kind: 'assistant', text: 'Failed: Start a Circuit Run',
      action: {
        kind: 'start_circuit_run', state: 'failed', taskId: 'task-d', summary: 'Start a Circuit Run',
        fields: [{ label: 'Circuit', value: "This Mesh's issue review Circuit" }, { label: 'Prompt', value: 'Review the parser change' }], results: [],
        error: 'This mesh has no enabled issue review circuit. Create and enable one before queueing prompts.',
      },
    },
    { id: 'prompt/task-live', at: now - 20_000, author: 'You', kind: 'user', recipient: 'Companion', text: 'create an issue for the flaky retention test' },
    {
      id: 'action/task-live/3', at: now - 10_000, author: 'Companion', kind: 'assistant', text: 'Needs your confirmation: Create a GitHub issue in alondero/buildmesh',
      action: {
        kind: 'create_issue', state: 'proposed', taskId: 'task-live', summary: 'Create a GitHub issue in alondero/buildmesh',
        fields: [{ label: 'Title', value: 'Retention snapshot test fails under load' }, { label: 'Body', value: body }, { label: 'Labels', value: 'bug' }],
        results: [],
      },
    },
  ],
};
