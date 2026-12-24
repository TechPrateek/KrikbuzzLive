export const MAX_QUESTION_LENGTH = 300;
export const DEFAULT_SPEECH_LANG = 'en-IN';

export function getSpeechRecognitionConstructor(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return null;
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

export function isSpeechRecognitionSupported(win = typeof window !== 'undefined' ? window : null) {
  return Boolean(getSpeechRecognitionConstructor(win));
}

export function isSpeechSynthesisSupported(win = typeof window !== 'undefined' ? window : null) {
  return Boolean(
    win &&
      win.speechSynthesis &&
      typeof win.speechSynthesis.speak === 'function' &&
      typeof win.speechSynthesis.cancel === 'function' &&
      typeof win.SpeechSynthesisUtterance === 'function'
  );
}

export function clampTranscript(raw, maxLength = MAX_QUESTION_LENGTH) {
  const cleaned = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

export function mapRecognitionError(errorCode) {
  switch (errorCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return {
        status: 'permission_denied',
        message:
          'Microphone permission denied. Allow microphone access in your browser settings or type your question.',
      };
    case 'no-speech':
      return {
        status: 'no_speech',
        message: 'No speech detected. Tap the microphone and try speaking clearly.',
      };
    case 'audio-capture':
      return {
        status: 'error',
        message: 'No microphone was found on this device. Please type your question.',
      };
    case 'network':
      return {
        status: 'error',
        message: 'Speech recognition requires an internet connection.',
      };
    case 'aborted':
      return {
        status: 'idle',
        message: '',
      };
    default:
      return {
        status: 'error',
        message: 'Speech could not be recognized. Please try again or type your question.',
      };
  }
}

// Pure controller around Web Speech API so lifecycle and edge cases are unit-testable without React.
export function createSpeechRecognitionController({
  win = typeof window !== 'undefined' ? window : null,
  lang = DEFAULT_SPEECH_LANG,
  maxLength = MAX_QUESTION_LENGTH,
  isOffline = () => false,
  onStateChange = () => {},
  onTranscript = () => {},
} = {}) {
  const RecognitionCtor = getSpeechRecognitionConstructor(win);
  let recognition = null;
  let active = false;
  let receivedFinal = false;
  let receivedAny = false;
  let destroyed = false;
  let errorLocked = false;

  const setState = (status, message = '') => {
    if (destroyed) return;
    onStateChange({ status, message });
  };

  if (!RecognitionCtor) {
    return {
      supported: false,
      isActive: () => false,
      start: () => false,
      stop: () => {},
      cancel: () => {},
      reset: () => {},
      destroy: () => {
        destroyed = true;
      },
    };
  }

  function detachHandlers(instance) {
    if (!instance) return;
    instance.onstart = null;
    instance.onresult = null;
    instance.onerror = null;
    instance.onend = null;
    instance.onspeechend = null;
  }

  function cleanupInstance() {
    if (recognition) {
      detachHandlers(recognition);
      recognition = null;
    }
    active = false;
  }

  function start() {
    if (destroyed || active) {
      return false;
    }
    if (isOffline()) {
      setState('error', 'Internet connection required for voice input.');
      return false;
    }

    let instance;
    try {
      instance = new RecognitionCtor();
    } catch {
      setState('error', 'Speech recognition could not be started.');
      return false;
    }

    recognition = instance;
    active = true;
    receivedFinal = false;
    receivedAny = false;
    errorLocked = false;

    instance.lang = lang;
    instance.continuous = false;
    instance.interimResults = true;
    instance.maxAlternatives = 1;

    setState('listening', 'Listening...');

    instance.onstart = () => {
      if (destroyed || recognition !== instance) return;
      setState('listening', 'Listening...');
    };

    instance.onspeechend = () => {
      if (destroyed || recognition !== instance || errorLocked) return;
      setState('processing', 'Processing speech...');
    };

    instance.onresult = (event) => {
      if (destroyed || recognition !== instance) return;
      const results = event?.results;
      if (!results || results.length === 0) return;

      let combined = '';
      let hasFinal = false;
      for (let i = 0; i < results.length; i += 1) {
        const result = results[i];
        const alt = result && result[0];
        if (alt && typeof alt.transcript === 'string') {
          combined += `${alt.transcript} `;
        }
        if (result && result.isFinal) {
          hasFinal = true;
        }
      }

      const clamped = clampTranscript(combined, maxLength);
      if (clamped) {
        receivedAny = true;
        // Populate the input only; never auto-submit incomplete or final speech transcripts.
        onTranscript(clamped, { isFinal: hasFinal });
        if (hasFinal) {
          receivedFinal = true;
          setState('recognized', 'Speech recognized. Review and press Ask.');
          try {
            instance.stop();
          } catch {
            // Ignore duplicate stop errors.
          }
        } else {
          setState('processing', 'Processing speech...');
        }
      }
    };

    instance.onerror = (event) => {
      if (destroyed || recognition !== instance) return;
      const mapped = mapRecognitionError(event?.error);
      if (mapped.status === 'idle') {
        errorLocked = false;
        setState('idle', 'Ready to listen');
        return;
      }
      errorLocked = true;
      setState(mapped.status, mapped.message);
    };

    instance.onend = () => {
      if (destroyed || recognition !== instance) return;
      const hadFinal = receivedFinal;
      const hadAny = receivedAny;
      const hadError = errorLocked;
      cleanupInstance();
      if (!hadError) {
        if (hadFinal || hadAny) {
          setState('recognized', 'Speech recognized. Review and press Ask.');
        } else {
          setState('no_speech', 'No speech detected. Tap the microphone and try speaking clearly.');
        }
      }
    };

    try {
      instance.start();
      return true;
    } catch {
      cleanupInstance();
      setState('error', 'Could not start speech recognition. Please try again.');
      return false;
    }
  }

  function stop() {
    if (!recognition) return;
    setState('processing', 'Processing speech...');
    try {
      recognition.stop();
    } catch {
      cleanupInstance();
      setState('idle', 'Ready to listen');
    }
  }

  function cancel() {
    if (!recognition) {
      active = false;
      setState('idle', 'Ready to listen');
      return;
    }
    const instance = recognition;
    cleanupInstance();
    errorLocked = true;
    try {
      instance.abort();
    } catch {
      // Ignore abort errors on already-ended instances.
    }
    setState('idle', 'Ready to listen');
  }

  function reset() {
    if (active) return;
    errorLocked = false;
    setState('idle', 'Ready to listen');
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    const instance = recognition;
    cleanupInstance();
    if (instance) {
      try {
        instance.abort();
      } catch {
        // Ignore abort errors on cleanup.
      }
    }
  }

  return {
    supported: true,
    isActive: () => active,
    start,
    stop,
    cancel,
    reset,
    destroy,
  };
}

// Pure controller around browser SpeechSynthesis so spoken answer playback avoids overlaps and leaks.
export function createSpeechSynthesisController({
  win = typeof window !== 'undefined' ? window : null,
  lang = DEFAULT_SPEECH_LANG,
  onStateChange = () => {},
} = {}) {
  const supported = isSpeechSynthesisSupported(win);
  let speakingId = null;
  let activeUtterance = null;
  let destroyed = false;

  const emit = () => {
    if (!destroyed) {
      onStateChange({ speakingId });
    }
  };

  function stop() {
    if (!supported) {
      speakingId = null;
      return;
    }
    if (activeUtterance) {
      activeUtterance.onend = null;
      activeUtterance.onerror = null;
      activeUtterance = null;
    }
    try {
      win.speechSynthesis.cancel();
    } catch {
      // Ignore synthesis cancel errors.
    }
    speakingId = null;
    emit();
  }

  function speak(id, text) {
    if (!supported || destroyed) {
      return false;
    }
    const cleanText = String(text || '').trim();
    if (!cleanText) {
      return false;
    }

    // Cancel any existing utterance first so answers never overlap.
    stop();

    const utterance = new win.SpeechSynthesisUtterance(cleanText);
    utterance.lang = lang;
    utterance.rate = 1;
    utterance.pitch = 1;

    activeUtterance = utterance;
    speakingId = id;
    emit();

    utterance.onend = () => {
      if (activeUtterance !== utterance) return;
      activeUtterance = null;
      speakingId = null;
      emit();
    };

    utterance.onerror = () => {
      if (activeUtterance !== utterance) return;
      activeUtterance = null;
      speakingId = null;
      emit();
    };

    try {
      win.speechSynthesis.speak(utterance);
      return true;
    } catch {
      activeUtterance = null;
      speakingId = null;
      emit();
      return false;
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (supported) {
      if (activeUtterance) {
        activeUtterance.onend = null;
        activeUtterance.onerror = null;
        activeUtterance = null;
      }
      try {
        win.speechSynthesis.cancel();
      } catch {
        // Ignore cleanup errors.
      }
    }
    speakingId = null;
  }

  return {
    supported,
    getSpeakingId: () => speakingId,
    speak,
    stop,
    destroy,
  };
}
