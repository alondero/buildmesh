import { describe, expect, it } from 'vitest';
import {
  deriveReviewFromFiles,
  groupChangedFiles,
  parseReviewHeaders,
  reviewForFiles,
} from '../../src/lib/changeSetReview';
import type { GitStatus } from '../../src/types/generated/GitStatus';

const FILES: GitStatus[] = [
  { path: 'package-lock.json', status: 'modified', additions: 90, deletions: 1, review_group: 'lockfile', review_reason: 'dependency lockfile' },
  { path: 'tests/app.test.ts', status: 'added', additions: 10, deletions: 0, review_group: 'tests', review_reason: 'test file' },
  { path: 'src/generated/api.ts', status: 'modified', additions: 80, deletions: 0, review_group: 'generated', review_reason: 'generated or build output' },
  { path: 'src/app.ts', status: 'modified', additions: 7, deletions: 2, review_group: 'source', review_reason: 'hand-written source or configuration' },
  { path: 'src/lib.ts', status: 'modified', additions: 3, deletions: 0, review_group: 'source' },
];

describe('changeSetReview', () => {
  it('groups files in review-weight order with deterministic path order and reasons', () => {
    const sections = groupChangedFiles(FILES);
    expect(sections.map((section) => section.group)).toEqual([
      'source',
      'tests',
      'generated',
      'lockfile',
    ]);
    expect(sections[0].files.map((file) => file.path)).toEqual(['src/app.ts', 'src/lib.ts']);
    expect(sections[0].reason).toBe('hand-written source or configuration');
    expect(sections[0].mechanical).toBe(false);
    expect(sections[3].mechanical).toBe(true);
    expect(sections[3].reason).toBe('dependency lockfile');
  });

  it('derives a fallback summary from the rows it received', () => {
    const review = deriveReviewFromFiles(FILES);
    expect(review.reading_files).toBe(3);
    expect(review.reading_additions).toBe(20);
    expect(review.reading_deletions).toBe(2);
    expect(review.mechanical_files).toBe(2);
    expect(review.mechanical_additions).toBe(170);
    expect(review.mechanical_deletions).toBe(1);
    expect(review.suggest_split).toBe(false);
  });

  it('prefers the server review summary when present', () => {
    const server = {
      reading_files: 3,
      reading_additions: 20,
      reading_deletions: 2,
      mechanical_files: 2,
      mechanical_additions: 170,
      mechanical_deletions: 1,
      suggest_split: true,
      split_prompt: 'Please split this change set.',
    };
    expect(reviewForFiles(FILES, server)).toBe(server);
  });

  it('parses the mobile review headers and ignores an incomplete set', () => {
    const headers: Record<string, string> = {
      'X-Buildmesh-Review-Reading-Files': '3',
      'X-Buildmesh-Review-Reading-Additions': '20',
      'X-Buildmesh-Review-Reading-Deletions': '2',
      'X-Buildmesh-Review-Mechanical-Files': '2',
      'X-Buildmesh-Review-Mechanical-Additions': '170',
      'X-Buildmesh-Review-Mechanical-Deletions': '1',
      'X-Buildmesh-Review-Suggest-Split': 'true',
      'X-Buildmesh-Review-Split-Prompt': 'Please split this change set.',
    };
    expect(parseReviewHeaders((name) => headers[name] ?? null)).toEqual({
      reading_files: 3,
      reading_additions: 20,
      reading_deletions: 2,
      mechanical_files: 2,
      mechanical_additions: 170,
      mechanical_deletions: 1,
      suggest_split: true,
      split_prompt: 'Please split this change set.',
    });
    const incomplete = { ...headers };
    delete incomplete['X-Buildmesh-Review-Mechanical-Files'];
    expect(parseReviewHeaders((name) => incomplete[name] ?? null)).toBeNull();
  });
});
