import { listen } from '../tauri/eventListen';
import { createStreamSubscription } from './streamSubscription';

export const MESH_SETUP_PROPOSAL_CHANGED_EVENT = 'mesh-setup-proposal-changed';

const subscription = createStreamSubscription<number>(
  'meshSetupProposalStream',
  async (notify) => listen<unknown>(MESH_SETUP_PROPOSAL_CHANGED_EVENT, ({ payload }) => {
    if (typeof payload === 'number' && Number.isFinite(payload)) notify(payload);
  }),
);

export function subscribeMeshSetupProposalChanges(listener: (meshId: number) => void): () => void {
  return subscription.subscribe(listener);
}

export function __resetMeshSetupProposalStreamForTests(): void {
  subscription.reset();
}
