// Issue #2896: two fresh (idle) Agent Nodes in the same mesh, so one workspace
// render mounts two terminals at once. The steps file gives the two panes
// different widths and reads the `spawn_agent` request each node sends.
const nodeDefaults = {
  env: 'windows',
  provider: 'anthropic',
  cli_session_id: null,
  worktree_name: null,
  use_worktree: true,
  source_issue: null,
  source_pr: null,
  head_repo_owner: null,
  head_repo_clone_url: null,
  source_pr_pinned_sha: null,
  is_pinned: false,
  signal_health: null,
  worktree_path: null,
  created_at: '1970-01-01T00:00:00Z',
};

export default {
  list_agent_nodes: [
    { ...nodeDefaults, id: 1, mesh_id: 1, name: 'wide-pane', path: '/home/user/buildmesh', branch: 'origin/main', status: 'idle', position: 0 },
    { ...nodeDefaults, id: 2, mesh_id: 1, name: 'narrow-pane', path: '/home/user/buildmesh', branch: 'origin/main', status: 'idle', position: 1 },
  ],
};
