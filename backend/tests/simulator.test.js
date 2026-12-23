const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  startSimulator,
  stopSimulator,
  stopAllSimulators,
  isSimulatorRunning,
} = require('../src/services/simulator');

describe('simulator lifecycle (pause/resume & no duplicate timers)', () => {
  const originalEnv = process.env.SIMULATOR_ENABLED;

  afterEach(() => {
    stopAllSimulators();
    if (originalEnv === undefined) {
      delete process.env.SIMULATOR_ENABLED;
    } else {
      process.env.SIMULATOR_ENABLED = originalEnv;
    }
  });

  it('returns the same timer when startSimulator is called twice', () => {
    delete process.env.SIMULATOR_ENABLED;
    const t1 = startSimulator('demo');
    const t2 = startSimulator('demo');

    assert.ok(t1);
    assert.equal(t1, t2);
    assert.equal(isSimulatorRunning('demo'), true);
  });

  it('pauses on stopSimulator and resumes cleanly on next startSimulator', () => {
    delete process.env.SIMULATOR_ENABLED;
    const t1 = startSimulator('demo');
    assert.equal(isSimulatorRunning('demo'), true);

    const stopped = stopSimulator('demo');
    assert.equal(stopped, true);
    assert.equal(isSimulatorRunning('demo'), false);
    assert.equal(stopSimulator('demo'), false);

    const t2 = startSimulator('demo');
    assert.ok(t2);
    assert.notEqual(t1, t2);
    assert.equal(isSimulatorRunning('demo'), true);
  });

  it('does not start when SIMULATOR_ENABLED=false', () => {
    process.env.SIMULATOR_ENABLED = 'false';
    const timer = startSimulator('demo');
    assert.equal(timer, null);
    assert.equal(isSimulatorRunning('demo'), false);
  });
});
