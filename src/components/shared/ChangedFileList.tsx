import { useMemo, type ReactNode } from 'react';
import type { GitStatus } from '../../lib/tauri/git';
import { VirtualRowList } from './VirtualRowList';

export interface ChangedFileListProps {
  files: GitStatus[];
  renderRow: (file: GitStatus, index: number) => ReactNode;
  estimatedRowHeight: number;
  className?: string;
  header?: ReactNode;
  selectedPath?: string | null;
  overscan?: number;
  spacerTag?: 'div' | 'ul';
  rowTag?: 'div' | 'li';
  resetKey?: string | number;
}

export function ChangedFileList({
  files,
  renderRow,
  estimatedRowHeight,
  className,
  header,
  selectedPath,
  overscan,
  spacerTag,
  rowTag,
  resetKey,
}: ChangedFileListProps) {
  const selectedIndex = useMemo(() => {
    if (!selectedPath) return -1;
    return files.findIndex((file) => file.path === selectedPath);
  }, [files, selectedPath]);

  return (
    <VirtualRowList
      items={files}
      rowKey={(file) => file.path}
      renderRow={renderRow}
      estimatedRowHeight={estimatedRowHeight}
      className={className}
      header={header}
      selectedIndex={selectedIndex}
      selectedKey={selectedPath ?? null}
      overscan={overscan}
      spacerTag={spacerTag}
      rowTag={rowTag}
      resetKey={resetKey}
    />
  );
}
