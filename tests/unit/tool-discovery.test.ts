import { describe, expect, it } from 'vitest';
import {
  TOOL_DISCOVERY_GROUPS,
  TOOL_DISCOVERY_TILES,
} from '../../src/components/CommandOmnibar/toolDiscovery';

describe('tool discovery groups', () => {
  it('groups the two project destinations together, not with code browsing', () => {
    // The palette's start screen is where the pre-split IA was most visible:
    // Project Settings sat beside Files and Agent Changes. Configuration and
    // maintenance now share a "Project" heading (issue #1460).
    const project = TOOL_DISCOVERY_GROUPS.find((g) => g.id === 'project');
    expect(project?.tiles.map((t) => t.tab)).toEqual(['properties', 'worktrees']);
    const code = TOOL_DISCOVERY_GROUPS.find((g) => g.id === 'code');
    expect(code?.tiles.map((t) => t.tab)).toEqual(['files', 'review', 'runRecord', 'overlaps']);
  });

  it('labels the two destinations with their user-facing names', () => {
    // The Repository destination was renamed from "Worktree Manager"
    // (issue #1460); the tile title comes from probeContext, so the palette,
    // the title bar, and the inspector header cannot drift apart.
    const tiles = TOOL_DISCOVERY_TILES;
    expect(tiles.find((t) => t.tab === 'properties')?.title).toBe('Project Settings');
    expect(tiles.find((t) => t.tab === 'worktrees')?.title).toBe('Repository');
  });
});
