export const SEMANTIC_DESCRIPTION =
  'Sample permission: run npm install and execute the repository build script in /home/user/buildmesh\n' +
  'Then continue with /home/user/buildmesh/very/long/unbroken/repository/path/buildmesh-release-script.sh';

export const REPLACEMENT_DESCRIPTION =
  'Replacement request: run npm test in the playground checkout before continuing';

export default {
  list_semantic_turns: [
    { node_id: 2, kind: 'command_confirmation', description: SEMANTIC_DESCRIPTION },
  ],
};
