import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import JumpScreen from '../../src/mobile/screens/JumpScreen';
import { buildJumpIndex, parseJumpId, searchJump } from '../../src/mobile/jumpSearch';
import type { AgentNode, Mesh } from '../../src/mobile/api';

const meshA = { id: 1, name: 'Buildmesh', path: '/repo/buildmesh', base_ref: 'main' } as Mesh;
const meshB = { id: 2, name: 'Website', path: '/repo/website', base_ref: 'main' } as Mesh;
const node = {
  id: 7,
  mesh_id: 1,
  name: 'Fix deadline',
  branch: 'feat/deadline',
  provider: 'claude',
  status: 'running',
} as AgentNode;
const issue = {
  number: 42,
  title: 'Fix deadline',
  body: '',
  url: 'https://github.com/octo/r/issues/42',
  state: 'open',
  labels: ['bug'],
  blocked_by: [],
  author: 'octo',
} as const;
const pull = {
  number: 7,
  title: 'Ship deadline',
  head_ref: 'feat/deadline',
  state: 'open',
} as const;

function feed(items: unknown[]) {
  return {
    items,
    completeness: { returned: items.length, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: null },
  };
}

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('mobile jump index', () => {
  it('searches meshes, issues, pull requests and agents', () => {
    const index = buildJumpIndex({
      meshes: [meshA, meshB],
      nodes: [node],
      issues: [{ meshId: 1, items: [issue] }],
      pullRequests: [{ meshId: 1, items: [pull] }],
    });
    expect(searchJump(index, 'website').map((item) => item.id)).toEqual(['mesh:2']);
    expect(searchJump(index, '#42').map((item) => item.id)).toEqual(['issue:1:42']);
    expect(searchJump(index, 'ship').map((item) => item.id)).toEqual(['pull:1:7']);
    expect(searchJump(index, 'deadline').map((item) => item.id)).toEqual(expect.arrayContaining(['issue:1:42', 'pull:1:7', 'node:7']));
    expect(searchJump(index, '   ')).toEqual([]);
  });

  it('parses each result identity and rejects malformed ids', () => {
    expect(parseJumpId('mesh:2')).toEqual({ kind: 'mesh', meshId: 2 });
    expect(parseJumpId('node:7')).toEqual({ kind: 'node', nodeId: 7 });
    expect(parseJumpId('issue:1:42')).toEqual({ kind: 'issue', meshId: 1, number: 42 });
    expect(parseJumpId('pull:1:7')).toEqual({ kind: 'pull', meshId: 1, number: 7 });
    expect(parseJumpId('pull:1')).toBeNull();
    expect(parseJumpId('mesh:-2')).toBeNull();
    expect(parseJumpId('other:1')).toBeNull();
  });
});

describe('browser Jump screen', () => {
  afterEach(() => vi.unstubAllGlobals());

  function mockApi(secondMeshFails = false) {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/meshes') return response([meshA, meshB]);
      if (url === '/api/nodes') return response([node]);
      if (url === '/api/meshes/1/issues') return response(feed([issue]));
      if (url === '/api/meshes/1/pulls?state=open') return response(feed([pull]));
      if (url === '/api/meshes/2/issues') {
        return secondMeshFails ? response({ error: 'GitHub unavailable' }, 502) : response(feed([]));
      }
      if (url === '/api/meshes/2/pulls?state=open') return response(feed([]));
      return response([]);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('jumps to a mesh, issue, pull request and agent', async () => {
    mockApi();
    const onOpenMesh = vi.fn();
    const onOpenIssue = vi.fn();
    const onOpenPull = vi.fn();
    const onOpenNode = vi.fn();
    render(
      <JumpScreen
        onBack={vi.fn()}
        onAuthFailed={vi.fn()}
        onOpenMesh={onOpenMesh}
        onOpenIssue={onOpenIssue}
        onOpenPull={onOpenPull}
        onOpenNode={onOpenNode}
      />,
    );
    const search = await screen.findByLabelText('Jump to');
    fireEvent.change(search, { target: { value: 'website' } });
    fireEvent.click(await screen.findByTestId('jump-result-mesh:2'));
    expect(onOpenMesh).toHaveBeenCalledWith(meshB);

    fireEvent.change(search, { target: { value: '#42' } });
    fireEvent.click(await screen.findByTestId('jump-result-issue:1:42'));
    expect(onOpenIssue).toHaveBeenCalledWith(meshA, 42);

    fireEvent.change(search, { target: { value: 'ship deadline' } });
    fireEvent.click(await screen.findByTestId('jump-result-pull:1:7'));
    expect(onOpenPull).toHaveBeenCalledWith(meshA, 7);

    fireEvent.change(search, { target: { value: 'fix deadline' } });
    fireEvent.click(await screen.findByTestId('jump-result-node:7'));
    expect(onOpenNode).toHaveBeenCalledWith(node);
  });

  it('keeps results from readable meshes and reports a failed mesh read', async () => {
    mockApi(true);
    render(
      <JumpScreen
        onBack={vi.fn()}
        onAuthFailed={vi.fn()}
        onOpenMesh={vi.fn()}
        onOpenIssue={vi.fn()}
        onOpenPull={vi.fn()}
        onOpenNode={vi.fn()}
      />,
    );
    expect(await screen.findByText(/Could not load issues for Website/i)).toBeTruthy();
    const search = screen.getByLabelText('Jump to');
    fireEvent.change(search, { target: { value: 'deadline' } });
    await waitFor(() => expect(screen.getByTestId('jump-result-issue:1:42')).toBeTruthy());
  });
});
