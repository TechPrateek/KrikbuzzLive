import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_SPEECH_LANG,
  MAX_QUESTION_LENGTH,
  createSpeechRecognitionController,
  isSpeechRecognitionSupported,
} from './speech';

export function useSpeechRecognition({
  lang = DEFAULT_SPEECH_LANG,
  maxLength = MAX_QUESTION_LENGTH,
  isOffline = false,
  onTranscript,
} = {}) {
  const supported = isSpeechRecognitionSupported();
  const [state, setState] = useState(() => ({
    status: supported ? 'idle' : 'unsupported',
    message: supported
      ? 'Ready to listen'
      : 'Speech recognition unavailable in this browser. Type your question below.',
  }));

  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const isOfflineRef = useRef(isOffline);
  isOfflineRef.current = isOffline;

  const controllerRef = useRef(null);

  useEffect(() => {
    const controller = createSpeechRecognitionController({
      lang,
      maxLength,
      isOffline: () => isOfflineRef.current,
      onStateChange: setState,
      onTranscript: (text, meta) => {
        if (onTranscriptRef.current) {
          onTranscriptRef.current(text, meta);
        }
      },
    });
    controllerRef.current = controller;

    return () => {
      controller.destroy();
      controllerRef.current = null;
    };
  }, [lang, maxLength]);

  // Stop active listening immediately if the browser goes offline.
  useEffect(() => {
    if (isOffline && controllerRef.current?.isActive()) {
      controllerRef.current.cancel();
    }
  }, [isOffline]);

  const start = useCallback(() => {
    return controllerRef.current ? controllerRef.current.start() : false;
  }, []);

  const stop = useCallback(() => {
    controllerRef.current?.stop();
  }, []);

  const cancel = useCallback(() => {
    controllerRef.current?.cancel();
  }, []);

  const resetStatus = useCallback(() => {
    controllerRef.current?.reset();
  }, []);

  return {
    supported,
    status: state.status,
    statusMessage: state.message,
    isListening: state.status === 'listening' || state.status === 'processing',
    start,
    stop,
    cancel,
    resetStatus,
  };
}
