import type { ChangeSetReview } from '../types/generated/ChangeSetReview';
import type { GitStatus } from '../types/generated/GitStatus';
import type { ReviewGroup } from '../types/generated/ReviewGroup';

export type { ChangeSetReview, ReviewGroup };

export const REVIEW_GROUPS: ReviewGroup[] = [
  'source',
  'tests',
  'generated',
  'lockfile',
  'snapshot',
];

export const REVIEW_GROUP_META: Record<
  ReviewGroup,
  { label: string; reason: string; mechanical: boolean }
> = {
  source: { label: 'Source', reason: 'hand-written source or configuration', mechanical: false },
  tests: { label: 'Tests', reason: 'test file', mechanical: false },
  generated: { label: 'Generated', reason: 'generated or build output', mechanical: true },
  lockfile: { label: 'Lockfile', reason: 'dependency lockfile', mechanical: true },
  snapshot: { label: 'Snapshot', reason: 'recorded test snapshot', mechanical: true },
};

export interface ReviewGroupSection {
  group: ReviewGroup;
  label: string;
  reason: string;
  mechanical: boolean;
  files: GitStatus[];
}

function isReviewGroup(value: unknown): value is ReviewGroup {
  return typeof value === 'string' && (REVIEW_GROUPS as string[]).includes(value);
}

export function reviewGroupForFile(file: GitStatus): ReviewGroup {
  return isReviewGroup(file.review_group) ? file.review_group : 'source';
}

export function reviewReasonForFile(file: GitStatus, group = reviewGroupForFile(file)): string {
  return file.review_reason || REVIEW_GROUP_META[group].reason;
}


export function groupChangedFiles(files: GitStatus[]): ReviewGroupSection[] {
  const buckets = new Map<ReviewGroup, GitStatus[]>();
  for (const file of files) {
    const group = reviewGroupForFile(file);
    const bucket = buckets.get(group);
    if (bucket) bucket.push(file);
    else buckets.set(group, [file]);
  }
  return REVIEW_GROUPS.filter((group) => buckets.has(group)).map((group) => {
    const groupFiles = [...(buckets.get(group) ?? [])].sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
    const meta = REVIEW_GROUP_META[group];
    return {
      group,
      label: meta.label,
      reason: reviewReasonForFile(groupFiles[0], group),
      mechanical: meta.mechanical,
      files: groupFiles,
    };
  });
}

export function deriveReviewFromFiles(files: GitStatus[]): ChangeSetReview {
  const review: ChangeSetReview = {
    reading_files: 0,
    reading_additions: 0,
    reading_deletions: 0,
    mechanical_files: 0,
    mechanical_additions: 0,
    mechanical_deletions: 0,
    suggest_split: false,
    split_prompt: '',
  };
  for (const file of files) {
    const group = reviewGroupForFile(file);
    if (REVIEW_GROUP_META[group].mechanical) {
      review.mechanical_files += 1;
      review.mechanical_additions += file.additions;
      review.mechanical_deletions += file.deletions;
    } else {
      review.reading_files += 1;
      review.reading_additions += file.additions;
      review.reading_deletions += file.deletions;
    }
  }
  return review;
}

export function reviewForFiles(files: GitStatus[], review?: ChangeSetReview | null): ChangeSetReview {
  return review ?? deriveReviewFromFiles(files);
}

export const REVIEW_HEADER_NAMES = {
  readingFiles: 'X-Buildmesh-Review-Reading-Files',
  readingAdditions: 'X-Buildmesh-Review-Reading-Additions',
  readingDeletions: 'X-Buildmesh-Review-Reading-Deletions',
  mechanicalFiles: 'X-Buildmesh-Review-Mechanical-Files',
  mechanicalAdditions: 'X-Buildmesh-Review-Mechanical-Additions',
  mechanicalDeletions: 'X-Buildmesh-Review-Mechanical-Deletions',
  suggestSplit: 'X-Buildmesh-Review-Suggest-Split',
  splitPrompt: 'X-Buildmesh-Review-Split-Prompt',
} as const;

export function parseReviewHeaders(
  getHeader: (name: string) => string | null | undefined,
): ChangeSetReview | null {
  const numberHeader = (name: string): number | null => {
    const raw = getHeader(name);
    if (raw === null || raw === undefined || raw.trim() === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const readingFiles = numberHeader(REVIEW_HEADER_NAMES.readingFiles);
  const readingAdditions = numberHeader(REVIEW_HEADER_NAMES.readingAdditions);
  const readingDeletions = numberHeader(REVIEW_HEADER_NAMES.readingDeletions);
  const mechanicalFiles = numberHeader(REVIEW_HEADER_NAMES.mechanicalFiles);
  const mechanicalAdditions = numberHeader(REVIEW_HEADER_NAMES.mechanicalAdditions);
  const mechanicalDeletions = numberHeader(REVIEW_HEADER_NAMES.mechanicalDeletions);
  if (
    readingFiles === null ||
    readingAdditions === null ||
    readingDeletions === null ||
    mechanicalFiles === null ||
    mechanicalAdditions === null ||
    mechanicalDeletions === null
  ) {
    return null;
  }
  return {
    reading_files: readingFiles,
    reading_additions: readingAdditions,
    reading_deletions: readingDeletions,
    mechanical_files: mechanicalFiles,
    mechanical_additions: mechanicalAdditions,
    mechanical_deletions: mechanicalDeletions,
    suggest_split: getHeader(REVIEW_HEADER_NAMES.suggestSplit) === 'true',
    split_prompt: getHeader(REVIEW_HEADER_NAMES.splitPrompt) ?? '',
  };
}
