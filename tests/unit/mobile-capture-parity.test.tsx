import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CaptureIdea from '../../src/mobile/screens/CaptureIdea';
import { appendDictation, dictationErrorMessage, startDictation } from '../../src/mobile/dictation';
import type { AgentNode, Mesh, Provider } from '../../src/mobile/api';
import savedPromptsFixture from '../../android/app/src/test/resources/mobile-wire/saved_prompts.json';

const mesh = { id: 1, name: 'Buildmesh' } as Mesh;
const provider = {
  id: 'anthropic',
  label: 'Claude Code',
  capabilities: { supports_prefill: true, accepts_initial_prompt: true },
} as Provider;
const node = { id: 7, mesh_id: 1, name: 'Fix search', provider: 'anthropic', status: 'idle' } as AgentNode;

class FakeRecognition {
  static instances: FakeRecognition[] = [];
  lang = '';
  continuous = false;
  interimResults = false;
  maxAlternatives = 0;
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = false;
  stopped = false;
  aborted = false;
  constructor() {
    FakeRecognition.instances.push(this);
  }
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
    this.onend?.();
  }
  abort() {
    this.aborted = true;
  }
  emitResult(transcript: string) {
    this.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript } }],
    });
  }
  emitError(error: string) {
    this.onerror?.({ error });
  }
  end() {
    this.onend?.();
  }
}

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('dictation helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'SpeechRecognition');
    Reflect.deleteProperty(window, 'webkitSpeechRecognition');
  });

  it('appends dictated text with one separator and preserves existing line breaks', () => {
    expect(appendDictation('', ' Fix tests ')).toBe('Fix tests');
    expect(appendDictation('Investigate:', 'Fix tests')).toBe('Investigate: Fix tests');
    expect(appendDictation('Line one\n', 'Line two')).toBe('Line one\nLine two');
    expect(appendDictation('Keep', '   ')).toBe('Keep');
  });

  it('maps speech failures to actionable recovery text', () => {
    expect(dictationErrorMessage('not-allowed')).toMatch(/permission/i);
    expect(dictationErrorMessage('no-speech')).toMatch(/No speech/i);
    expect(dictationErrorMessage('audio-capture')).toMatch(/No microphone/i);
    expect(dictationErrorMessage('network')).toMatch(/network/i);
    expect(dictationErrorMessage('unsupported')).toMatch(/wasn't available/i);
  });

  it('returns null when the browser has no speech recognizer', () => {
    Reflect.deleteProperty(window, 'SpeechRecognition');
    Reflect.deleteProperty(window, 'webkitSpeechRecognition');
    expect(startDictation({ onResult: vi.fn(), onError: vi.fn(), onEnd: vi.fn() })).toBeNull();
  });

  it('delivers final transcripts and ignores aborted sessions', () => {
    Reflect.set(window, 'SpeechRecognition', FakeRecognition);
    FakeRecognition.instances = [];
    const onResult = vi.fn();
    const onError = vi.fn();
    const onEnd = vi.fn();
    const session = startDictation({ onResult, onError, onEnd });
    expect(session).not.toBeNull();
    const recognition = FakeRecognition.instances[0];
    expect(recognition.started).toBe(true);
    expect(recognition.lang).toBe('en-US');
    recognition.emitResult('Fix the tests');
    expect(onResult).toHaveBeenCalledWith('Fix the tests');
    recognition.emitError('aborted');
    expect(onError).not.toHaveBeenCalled();
    recognition.end();
    expect(onEnd).toHaveBeenCalledTimes(1);
    session!.abort();
    expect(recognition.onresult).toBeNull();
    expect(recognition.onend).toBeNull();
  });
});

describe('browser capture parity', () => {
  beforeEach(() => {
    localStorage.clear();
    Reflect.set(window, 'SpeechRecognition', FakeRecognition);
    FakeRecognition.instances = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'SpeechRecognition');
    Reflect.deleteProperty(window, 'webkitSpeechRecognition');
  });

  it('dictates into the editable prompt and saves the draft', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ outcome: 'active', node, operation_key: 'op' })));
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} onStarted={vi.fn()} onAuthFailed={vi.fn()} />);
    const textarea = screen.getByLabelText('Your idea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Investigate:' } });
    fireEvent.click(screen.getByTestId('dictate-prompt'));
    const recognition = FakeRecognition.instances[0];
    expect(recognition.started).toBe(true);
    act(() => recognition.emitResult('Fix the tests'));
    expect(textarea.value).toBe('Investigate: Fix the tests');
    expect(await screen.findByText('Draft saved on this phone')).toBeTruthy();
    expect(localStorage.getItem('buildmesh_mobile_idea')).toBe('Investigate: Fix the tests');
    fireEvent.click(screen.getByTestId('dictate-prompt'));
    expect(recognition.stopped).toBe(true);
    expect(screen.getByTestId('dictate-prompt')).toHaveProperty('disabled', false);
  });

  it('shows a recovery message when speech input is unsupported and preserves the draft', () => {
    Reflect.deleteProperty(window, 'SpeechRecognition');
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} onStarted={vi.fn()} onAuthFailed={vi.fn()} />);
    const textarea = screen.getByLabelText('Your idea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Keep this' } });
    fireEvent.click(screen.getByTestId('dictate-prompt'));
    expect(screen.getByTestId('dictation-error').textContent).toMatch(/wasn't available/i);
    expect(textarea.value).toBe('Keep this');
  });

  it('shows a permission recovery message from the speech recognizer', () => {
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} onStarted={vi.fn()} onAuthFailed={vi.fn()} />);
    fireEvent.click(screen.getByTestId('dictate-prompt'));
    act(() => FakeRecognition.instances[0].emitError('not-allowed'));
    expect(screen.getByTestId('dictation-error').textContent).toMatch(/permission/i);
    act(() => FakeRecognition.instances[0].end());
    expect(screen.getByTestId('dictate-prompt')).toHaveProperty('disabled', false);
  });

  it('starts an agent from a saved desktop prompt and shows built-in prompts', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/prompts') return response(savedPromptsFixture);
      if (url === '/api/nodes/create') return response({ outcome: 'active', node, operation_key: 'op' });
      return response([]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onStarted = vi.fn();
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} onStarted={onStarted} onAuthFailed={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Saved prompts' }));
    expect(await screen.findByText('Review changes')).toBeTruthy();
    expect(screen.getByText('Diagnose a failing check')).toBeTruthy();
    fireEvent.click(screen.getByTestId('prompt-item-prompt-review'));
    expect((screen.getByLabelText('Your idea') as HTMLTextAreaElement).value)
      .toBe('Review the current changes and report issues.');
    fireEvent.click(screen.getByText('Start working on this'));
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith(node));
    const createCall = fetchMock.mock.calls.find(([url]) => url === '/api/nodes/create');
    expect(JSON.parse(String(createCall?.[1]?.body))).toMatchObject({
      mesh_id: 1,
      prompt: 'Review the current changes and report issues.',
    });
  });

  it('keeps built-in prompts usable when saved prompts fail to load', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/prompts') return response({ error: 'not found' });
      return response([]);
    }));
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} onStarted={vi.fn()} onAuthFailed={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Saved prompts' }));
    expect(await screen.findByText(/Saved prompts require an updated desktop app/i)).toBeTruthy();
    expect(screen.getByText('Review project quality')).toBeTruthy();
    fireEvent.click(screen.getByText('Review project quality'));
    expect((screen.getByLabelText('Your idea') as HTMLTextAreaElement).value).toContain('review the code');
  });

  it('does not offer the desktop Mesh setup prompt, which needs the desktop app to grant access', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response([])));
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} onStarted={vi.fn()} onAuthFailed={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Saved prompts' }));
    expect(await screen.findByText('Review project quality')).toBeTruthy();
    expect(screen.queryByText('Set up this Mesh for Buildmesh')).toBeNull();
  });
});
