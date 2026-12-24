import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_QUESTION_LENGTH,
  clampTranscript,
  createSpeechRecognitionController,
  createSpeechSynthesisController,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  mapRecognitionError,
} from '../src/speech.js';

function createMockRecognitionEnv({ ctorName = 'SpeechRecognition' } = {}) {
  const instances = [];

  class MockRecognition {
    constructor() {
      this.lang = '';
      this.continuous = false;
      this.interimResults = false;
      this.maxAlternatives = 0;
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      this.onstart = null;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      this.onspeechend = null;
      instances.push(this);
    }

    start() {
      this.started = true;
      if (this.onstart) this.onstart();
    }

    stop() {
      this.stopped = true;
      if (this.onend) this.onend();
    }

    abort() {
      this.aborted = true;
    }
  }

  const win = { [ctorName]: MockRecognition };
  return { win, instances };
}

function createMockSynthesisEnv() {
  const spoken = [];
  let cancelCount = 0;

  class MockUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.rate = 1;
      this.pitch = 1;
      this.onend = null;
      this.onerror = null;
    }
  }

  const win = {
    SpeechSynthesisUtterance: MockUtterance,
    speechSynthesis: {
      speak(utterance) {
        spoken.push(utterance);
      },
      cancel() {
        cancelCount += 1;
      },
    },
  };

  return {
    win,
    spoken,
    getCancelCount: () => cancelCount,
  };
}

describe('Voice Ask the Match speech helpers (mocked browser APIs)', () => {
  it('detects SpeechRecognition, webkitSpeechRecognition, SpeechSynthesis, and unsupported browsers', () => {
    assert.equal(isSpeechRecognitionSupported({}), false);
    assert.equal(isSpeechRecognitionSupported({ SpeechRecognition: function () {} }), true);
    assert.equal(isSpeechRecognitionSupported({ webkitSpeechRecognition: function () {} }), true);

    assert.equal(isSpeechSynthesisSupported({}), false);
    assert.equal(isSpeechSynthesisSupported(createMockSynthesisEnv().win), true);
  });

  it('clamps transcripts cleanly to the 300-character Ask limit', () => {
    assert.equal(clampTranscript('   Who   is\n  top scorer?  '), 'Who is top scorer?');
    const long = 'a'.repeat(350);
    assert.equal(clampTranscript(long).length, MAX_QUESTION_LENGTH);
  });

  it('handles start, duplicate-start prevention, interim/final transcripts, and stop', () => {
    const { win, instances } = createMockRecognitionEnv({ ctorName: 'webkitSpeechRecognition' });
    const states = [];
    const transcripts = [];

    const controller = createSpeechRecognitionController({
      win,
      lang: 'en-IN',
      onStateChange: (s) => states.push(s),
      onTranscript: (text, meta) => transcripts.push({ text, ...meta }),
    });

    assert.equal(controller.supported, true);
    assert.equal(controller.start(), true);
    assert.equal(controller.isActive(), true);
    // Duplicate start while already active must be rejected.
    assert.equal(controller.start(), false);
    assert.equal(instances.length, 1);

    const inst = instances[0];
    assert.equal(inst.lang, 'en-IN');
    assert.equal(inst.continuous, false);
    assert.equal(inst.interimResults, true);

    // Interim transcript updates state to processing without submitting.
    inst.onresult({
      results: [{ isFinal: false, 0: { transcript: 'Who is the' } }],
    });
    assert.equal(transcripts[0].text, 'Who is the');
    assert.equal(transcripts[0].isFinal, false);
    assert.equal(states[states.length - 1].status, 'processing');

    // Final transcript populates full clamped text and cleanly stops recognition.
    inst.onresult({
      results: [{ isFinal: true, 0: { transcript: 'Who is the top scorer?' } }],
    });
    assert.equal(transcripts[1].text, 'Who is the top scorer?');
    assert.equal(transcripts[1].isFinal, true);
    assert.equal(inst.stopped, true);
    assert.equal(controller.isActive(), false);
    assert.equal(states[states.length - 1].status, 'recognized');
  });

  it('handles permission denied, no-speech error, silent end, unsupported browser, and offline mode', () => {
    const permMapped = mapRecognitionError('not-allowed');
    assert.equal(permMapped.status, 'permission_denied');
    assert.match(permMapped.message, /denied/i);

    const unsupportedCtrl = createSpeechRecognitionController({ win: {} });
    assert.equal(unsupportedCtrl.supported, false);
    assert.equal(unsupportedCtrl.start(), false);

    let offline = true;
    const { win, instances } = createMockRecognitionEnv();
    const states = [];
    const ctrl = createSpeechRecognitionController({
      win,
      isOffline: () => offline,
      onStateChange: (s) => states.push(s),
    });

    // Offline blocks starting speech recognition.
    assert.equal(ctrl.start(), false);
    assert.equal(instances.length, 0);
    assert.equal(states[states.length - 1].status, 'error');

    // Online silent end emits no_speech status.
    offline = false;
    assert.equal(ctrl.start(), true);
    instances[0].onend();
    assert.equal(states[states.length - 1].status, 'no_speech');

    // Permission denied error sets permission_denied and cleans up on end.
    assert.equal(ctrl.start(), true);
    instances[1].onerror({ error: 'not-allowed' });
    instances[1].onend();
    assert.equal(states[states.length - 1].status, 'permission_denied');
    assert.equal(ctrl.isActive(), false);
  });

  it('detaches handlers and aborts active recognition on destroy (unmount cleanup)', () => {
    const { win, instances } = createMockRecognitionEnv();
    const ctrl = createSpeechRecognitionController({ win });
    assert.equal(ctrl.start(), true);
    const inst = instances[0];

    ctrl.destroy();
    assert.equal(inst.aborted, true);
    assert.equal(inst.onresult, null);
    assert.equal(inst.onerror, null);
    assert.equal(inst.onend, null);
    assert.equal(ctrl.start(), false);
  });

  it('speaks exact API answers via SpeechSynthesis, prevents overlapping utterances, and cleans up', () => {
    const { win, spoken, getCancelCount } = createMockSynthesisEnv();
    const stateIds = [];
    const synth = createSpeechSynthesisController({
      win,
      lang: 'en-IN',
      onStateChange: ({ speakingId }) => stateIds.push(speakingId),
    });

    const answer1 = 'Virat Kohli is the top scorer with 52 runs in Innings 1.';
    assert.equal(synth.speak('a-1', answer1), true);
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].text, answer1);
    assert.equal(synth.getSpeakingId(), 'a-1');

    // Speaking a second answer cancels the first utterance before starting the next.
    const answer2 = 'The current run rate is 8.5 runs per over.';
    assert.equal(synth.speak('a-2', answer2), true);
    assert.equal(getCancelCount(), 2);
    assert.equal(spoken.length, 2);
    assert.equal(spoken[1].text, answer2);
    assert.equal(synth.getSpeakingId(), 'a-2');

    // Completing utterance resets speakingId.
    spoken[1].onend();
    assert.equal(synth.getSpeakingId(), null);

    // destroy() cancels playback cleanly.
    synth.speak('a-3', 'India are 120/3 in 14.0 overs.');
    synth.destroy();
    assert.equal(synth.getSpeakingId(), null);
    assert.ok(getCancelCount() >= 4);
  });
});
