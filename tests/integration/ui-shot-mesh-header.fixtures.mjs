const health = {
  is_dirty: false,
  is_drifted: true,
  unpushed_ahead: 0,
  base_branch_holder: null,
  local_base_branch: 'main',
  current_branch: 'feature/x',
  current_short_sha: 'abc1234',
  authenticated: false,
};
const status = { name: 'main', ahead: 0, behind: 0, short_sha: 'abc1234' };
export default {
  get_mesh_health: health,
  get_mesh_git_state_batch: {
    branch_statuses: [
      { path: '/home/user/buildmesh', status, error: null },
      { path: '/home/user/playground', status, error: null },
    ],
    mesh_healths: [
      { mesh_id: 1, health, error: null },
      { mesh_id: 2, health: { ...health, is_drifted: false }, error: null },
    ],
  },
};
