import type { ChangedFileList } from '../../../src/types/generated/ChangedFileList';
import type { GitStatus } from '../../../src/types/generated/GitStatus';

export function changedFileList(
  files: GitStatus[] = [],
  total = files.length,
): ChangedFileList {
  return {
    files,
    total,
    summary: {
      total,
      added: files.filter(
        (file) => file.status === 'added' || file.status === 'untracked',
      ).length,
      modified: files.filter(
        (file) => file.status !== 'added' && file.status !== 'untracked' && file.status !== 'deleted',
      ).length,
      deleted: files.filter((file) => file.status === 'deleted').length,
    },
  };
}
