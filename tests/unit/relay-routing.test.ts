import { describe, expect, it } from 'vitest';
import {
  MAX_DIRECT_TARGETS, addressNode, escapeDraft, mentionOptions, routeComposer, type RoutingWorld,
} from '../../src/components/Relay/relayRouting';

const world: RoutingWorld = {
  meshes: [
    { id: 1, name: 'api' },
    { id: 2, name: 'api-gateway' },
    { id: 3, name: 'Web App' },
  ],
  nodes: [
    { id: 10, meshId: 1, name: 'fix-login' },
    { id: 11, meshId: 1, name: 'fix-login-flaky' },
    { id: 20, meshId: 2, name: 'rate-limit' },
    { id: 30, meshId: 3, name: 'nav bar' },
  ],
};

describe('Relay composer routing', () => {
  it('sends plain text to Companion across every Mesh', () => {
    expect(routeComposer('  What needs me today?  ', world)).toEqual({
      kind: 'companion', body: 'What needs me today?', targets: [],
    });
  });

  it('scopes Companion to one Mesh when only that Mesh is named', () => {
    expect(routeComposer('@api what is left on the login work?', world)).toEqual({
      kind: 'companion', body: 'what is left on the login work?', meshId: 1, meshName: 'api',
      targets: [{ kind: 'mesh', meshId: 1 }],
    });
  });

  it('sends directly to a node, without the mention in the delivered text', () => {
    expect(routeComposer('@api/fix-login rebase on main, then re-run the tests', world)).toEqual({
      kind: 'nodes', body: 'rebase on main, then re-run the tests', labels: ['api / fix-login'],
      targets: [{ kind: 'node', meshId: 1, nodeId: 10 }],
    });
  });

  it('matches the longest Mesh and node name, so one name being a prefix of another is not ambiguous', () => {
    const route = routeComposer('@api-gateway/rate-limit and @api/fix-login-flaky stop for now', world);
    expect(route).toMatchObject({
      kind: 'nodes',
      labels: ['api-gateway / rate-limit', 'api / fix-login-flaky'],
      targets: [{ kind: 'node', meshId: 2, nodeId: 20 }, { kind: 'node', meshId: 1, nodeId: 11 }],
      body: 'and stop for now',
    });
  });

  it('matches names with spaces and ignores case', () => {
    expect(routeComposer('@web app/nav bar ship it', world)).toMatchObject({
      kind: 'nodes', labels: ['Web App / nav bar'], body: 'ship it',
    });
    expect(routeComposer('@WEB APP status?', world)).toMatchObject({ kind: 'companion', meshId: 3 });
  });

  it('addresses each node once even when it is mentioned twice', () => {
    expect(routeComposer('@api/fix-login @api/fix-login go', world)).toMatchObject({
      kind: 'nodes', targets: [{ kind: 'node', meshId: 1, nodeId: 10 }],
    });
  });

  it('treats an escaped @ as text and removes the backslash', () => {
    expect(routeComposer('Use \\@types/node 22 in every Mesh', world)).toEqual({
      kind: 'companion', body: 'Use @types/node 22 in every Mesh', targets: [],
    });
    expect(routeComposer('email me at adam@example.com', world)).toMatchObject({ kind: 'companion' });
  });

  it('refuses an unknown mention loudly and says how to send a plain @', () => {
    const route = routeComposer('@nowhere do the thing', world);
    expect(route.kind).toBe('error');
    expect(route).toMatchObject({ message: expect.stringContaining('@nowhere') });
    expect(route).toMatchObject({ message: expect.stringContaining('\\@') });
    expect(routeComposer('@api/missing-node go', world).kind).toBe('error');
  });

  it('refuses mixing a Mesh with nodes, two Meshes, and a mention with no message', () => {
    expect(routeComposer('@api @api/fix-login go', world).kind).toBe('error');
    expect(routeComposer('@api @api-gateway compare', world)).toMatchObject({
      kind: 'error', message: expect.stringContaining('one Mesh at a time'),
    });
    expect(routeComposer('@api/fix-login', world)).toMatchObject({ kind: 'error', message: 'Write a message after the mention.' });
  });

  it('caps a direct message at the same number of nodes the backend accepts', () => {
    const many: RoutingWorld = {
      meshes: [{ id: 1, name: 'api' }],
      nodes: Array.from({ length: MAX_DIRECT_TARGETS + 1 }, (_, index) => ({ id: index + 1, meshId: 1, name: `n${String(index).padStart(2, '0')}` })),
    };
    const text = `${many.nodes.map(node => `@api/${node.name}`).join(' ')} stop`;
    expect(routeComposer(text, many).kind).toBe('error');
    const fits = `${many.nodes.slice(0, MAX_DIRECT_TARGETS).map(node => `@api/${node.name}`).join(' ')} stop`;
    expect(routeComposer(fits, many)).toMatchObject({ kind: 'nodes' });
  });

  it('is empty for whitespace', () => {
    expect(routeComposer('   \n ', world)).toEqual({ kind: 'empty' });
  });
});

describe('Relay direct commands', () => {
  it('parses each command without involving Companion', () => {
    expect(routeComposer('/open @api', world)).toEqual({ kind: 'command', command: { name: 'open', meshId: 1 } });
    expect(routeComposer('/open @api/fix-login', world)).toEqual({ kind: 'command', command: { name: 'open', meshId: 1, nodeId: 10 } });
    expect(routeComposer('/channel @api-gateway', world)).toEqual({ kind: 'command', command: { name: 'channel', meshId: 2 } });
    expect(routeComposer('/spawn @api', world)).toEqual({ kind: 'command', command: { name: 'spawn', meshId: 1 } });
    expect(routeComposer('/spawn @api fix the flaky login test', world)).toEqual({
      kind: 'command', command: { name: 'spawn', meshId: 1, prompt: 'fix the flaky login test' },
    });
    expect(routeComposer('/workspace', world)).toEqual({ kind: 'command', command: { name: 'workspace' } });
    expect(routeComposer('/HELP', world)).toEqual({ kind: 'command', command: { name: 'help' } });
  });

  it('refuses an unknown command and a command with the wrong target', () => {
    expect(routeComposer('/deploy @api', world)).toMatchObject({ kind: 'error', message: expect.stringContaining('/help') });
    expect(routeComposer('/open', world).kind).toBe('error');
    expect(routeComposer('/open @api @api-gateway', world).kind).toBe('error');
    expect(routeComposer('/channel @api/fix-login', world).kind).toBe('error');
    expect(routeComposer('/spawn @nowhere', world).kind).toBe('error');
  });
});

describe('mention suggestions', () => {
  const labels = (query: string) => mentionOptions(query, world).map(option => option.label);

  it('offers Meshes first for a bare @', () => {
    expect(labels('')).toEqual(['api', 'api-gateway', 'Web App']);
  });

  it('ranks a prefix match before a match inside the name, Meshes before nodes', () => {
    expect(labels('api')).toEqual(['api', 'api-gateway']);
    expect(labels('fix')).toEqual(['api / fix-login', 'api / fix-login-flaky']);
    expect(labels('gate')).toEqual(['api-gateway']);
  });

  it('narrows to one Mesh after the slash and inserts the full mention', () => {
    expect(mentionOptions('api/fix', world).map(option => option.insert)).toEqual(['@api/fix-login', '@api/fix-login-flaky']);
    expect(labels('api-g/')).toEqual(['api-gateway / rate-limit']);
  });

  it('stays bounded at fleet scale', () => {
    const fleet: RoutingWorld = {
      meshes: Array.from({ length: 50 }, (_, index) => ({ id: index + 1, name: `mesh-${index}` })),
      nodes: [],
    };
    expect(mentionOptions('mesh', fleet)).toHaveLength(8);
  });
});

describe('drafted answers', () => {
  it('escapes an @ in an offered answer so drafting it never addresses someone', () => {
    expect(escapeDraft('Use @types/node and ping @alice')).toBe('Use \\@types/node and ping \\@alice');
    expect(routeComposer(`@api/fix-login ${escapeDraft('Use @types/node')}`, world)).toMatchObject({
      kind: 'nodes', body: 'Use @types/node', labels: ['api / fix-login'],
    });
  });
});

describe('addressing a node from a Relay row', () => {
  it('tags an empty draft and keeps text already written', () => {
    expect(addressNode('', 10, world)).toBe('@api/fix-login ');
    expect(addressNode('rebase on main', 30, world)).toBe('@Web App/nav bar rebase on main');
  });

  it('adds to the nodes already tagged, once each', () => {
    expect(addressNode('@api/fix-login rebase', 20, world)).toBe('@api/fix-login @api-gateway/rate-limit rebase');
    expect(addressNode('@api/fix-login rebase', 10, world)).toBe('@api/fix-login rebase');
    expect(addressNode('@api/fix-login-flaky rebase', 10, world)).toBe('@api/fix-login-flaky @api/fix-login rebase');
  });

  it('replaces a leading Mesh tag, which cannot be combined with a node', () => {
    const draft = addressNode('@api rebase', 10, world)!;
    expect(draft).toBe('@api/fix-login rebase');
    expect(routeComposer(draft, world)).toMatchObject({ kind: 'nodes', body: 'rebase', targets: [{ nodeId: 10 }] });
  });

  it('refuses a node that is gone or whose name reaches another node', () => {
    expect(addressNode('hello', 99, world)).toBeUndefined();
    const twins = { ...world, nodes: [...world.nodes, { id: 12, meshId: 1, name: 'fix-login' }] };
    expect(addressNode('hello', 12, twins)).toBeUndefined();
  });
});
