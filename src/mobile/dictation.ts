type RecognitionResult = {
  isFinal: boolean;
  0?: { transcript?: string };
  length?: number;
};

type RecognitionEvent = {
  resultIndex?: number;
  results: ArrayLike<RecognitionResult>;
};

type RecognitionErrorEvent = {
  error?: string;
};

type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: RecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type RecognitionConstructor = new () => Recognition;

export type DictationSession = {
  stop: () => void;
  abort: () => void;
};

export type DictationHandlers = {
  onResult: (transcript: string) => void;
  onError: (code: string) => void;
  onEnd: () => void;
};

function recognitionConstructor(): RecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const scope = window as unknown as {
    SpeechRecognition?: RecognitionConstructor;
    webkitSpeechRecognition?: RecognitionConstructor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

export function dictationErrorMessage(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return "Microphone permission was denied. Allow microphone access for this site, or type your prompt.";
    case 'no-speech':
      return "No speech was recognised. Try the microphone again or type your prompt.";
    case 'audio-capture':
      return "No microphone is available. Type your prompt or use your keyboard's microphone.";
    case 'network':
      return "Speech recognition needs a network connection. Type your prompt or use your keyboard's microphone.";
    default:
      return "Speech input wasn't available. Type your prompt or use your keyboard's microphone.";
  }
}

export function appendDictation(existing: string, transcript: string): string {
  const addition = transcript.trim();
  if (!addition) return existing;
  const separator = existing.length === 0 || /\s$/.test(existing) ? '' : ' ';
  return `${existing}${separator}${addition}`;
}

export function startDictation(handlers: DictationHandlers): DictationSession | null {
  const Ctor = recognitionConstructor();
  if (!Ctor) return null;
  const recognition = new Ctor();
  recognition.lang = (typeof document !== 'undefined' && document.documentElement.lang) || 'en-US';
  recognition.continuous = false;
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    handlers.onEnd();
  };
  recognition.onresult = (event) => {
    const parts: string[] = [];
    for (let index = event.resultIndex ?? 0; index < event.results.length; index += 1) {
      const result = event.results[index];
      if (!result?.isFinal) continue;
      const transcript = result[0]?.transcript?.trim();
      if (transcript) parts.push(transcript);
    }
    if (parts.length > 0) handlers.onResult(parts.join(' '));
  };
  recognition.onerror = (event) => {
    const code = event.error || 'error';
    if (code !== 'aborted') handlers.onError(code);
  };
  recognition.onend = finish;
  try {
    recognition.start();
  } catch {
    handlers.onError('error');
    finish();
    return null;
  }
  return {
    stop: () => recognition.stop(),
    abort: () => {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      recognition.abort();
      ended = true;
    },
  };
}
