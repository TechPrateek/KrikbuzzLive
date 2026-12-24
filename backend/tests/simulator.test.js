const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../src/db');
const {
  getSimulatorMode,
  startSimulator,
  touchSimulator,
  setViewerCount,
  stopSimulator,
  stopAllSimulators,
  isSimulatorRunning,
} = require('../src/services/simulator');

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

describe('simulator lifecycle (always-live default and viewer-driven mode)', () => {
  const originalEnv = process.env.SIMULATOR_ENABLED;
  const originalModeEnv = process.env.SIMULATOR_MODE;
  const originalCommentaryEnv = process.env.COMMENTARY_ENABLED;
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  let insertedSeqs = [];

  beforeEach(() => {
    delete process.env.SIMULATOR_ENABLED;
    delete process.env.SIMULATOR_MODE;
    process.env.COMMENTARY_ENABLED = 'false';
    insertedSeqs = [];
    pool.connect = async () => ({
      query: (sql, params) => pool.query(sql, params),
      release() {},
    });
    pool.query = async (sql, params = []) => {
      if (sql.includes('FROM matches WHERE id = $1')) {
        return {
          rows: params[0] === 'demo' ? [{ id: 'demo', team_a: 'India', team_b: 'Australia' }] : [],
        };
      }
      if (sql.includes('MAX(seq)')) {
        const maxSeq = insertedSeqs.length ? insertedSeqs[insertedSeqs.length - 1] : 0;
        return { rows: [{ max_seq: maxSeq, max_cycle: 1 }] };
      }
      if (sql.includes('GROUP BY innings')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO balls')) {
        const seq = params[1];
        insertedSeqs.push(seq);
        return {
          rows: [
            {
              seq,
              match_id: params[0],
              cycle: params[2],
              innings: params[3],
              over: params[4],
              ball_in_over: params[5],
              batter: params[6],
              bowler: params[7],
              runs: params[8],
              extra_type: params[9],
              extra_runs: params[10],
              is_wicket: params[11],
              is_legal: params[12],
              commentary: params[13],
              created_at: new Date().toISOString(),
            },
          ],
        };
      }
      return { rows: [] };
    };
  });

  afterEach(async () => {
    stopAllSimulators();
    await flushMicrotasks();
    pool.query = originalQuery;
    pool.connect = originalConnect;
    if (originalEnv === undefined) {
      delete process.env.SIMULATOR_ENABLED;
    } else {
      process.env.SIMULATOR_ENABLED = originalEnv;
    }
    if (originalModeEnv === undefined) {
      delete process.env.SIMULATOR_MODE;
    } else {
      process.env.SIMULATOR_MODE = originalModeEnv;
    }
    if (originalCommentaryEnv === undefined) {
      delete process.env.COMMENTARY_ENABLED;
    } else {
      process.env.COMMENTARY_ENABLED = originalCommentaryEnv;
    }
  });

  it('returns the same timer when startSimulator or touchSimulator is called repeatedly', async () => {
    const t1 = startSimulator('demo');
    const t2 = touchSimulator('demo');
    const t3 = startSimulator('demo');
    await flushMicrotasks();

    assert.ok(t1);
    assert.equal(t1, t2);
    assert.equal(t1, t3);
    assert.equal(isSimulatorRunning('demo'), true);
  });

  it('inserts first ball immediately, extends 180s on touch, pauses after idle deadline, and resumes seq cleanly in viewer-driven mode', async (t) => {
    process.env.SIMULATOR_MODE = 'viewer-driven';
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });

    // Start via touchSimulator (simulates REST read): first ball should insert immediately.
    touchSimulator('demo');
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(isSimulatorRunning('demo'), true);
    assert.deepEqual(insertedSeqs, [1]);

    // Next ball arrives after 3000ms.
    t.mock.timers.tick(3000);
    await flushMicrotasks();
    assert.deepEqual(insertedSeqs, [1, 2]);

    // Touch again at 177s (just before 180s deadline) -> extends deadline another 180s.
    t.mock.timers.tick(174000);
    await flushMicrotasks();
    assert.equal(isSimulatorRunning('demo'), true);
    touchSimulator('demo');

    // Still running 177s after second touch.
    t.mock.timers.tick(177000);
    await flushMicrotasks();
    assert.equal(isSimulatorRunning('demo'), true);

    // Next 3s tick crosses the 180s deadline -> pauses without querying DB further.
    t.mock.timers.tick(3000);
    await flushMicrotasks();
    assert.equal(isSimulatorRunning('demo'), false);
    const countAtPause = insertedSeqs.length;

    t.mock.timers.tick(9000);
    await flushMicrotasks();
    assert.equal(insertedSeqs.length, countAtPause);

    // Resume after pause -> inserts immediately and continues monotonically without duplicate seq.
    touchSimulator('demo');
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(isSimulatorRunning('demo'), true);
    assert.equal(insertedSeqs[insertedSeqs.length - 1], countAtPause + 1);
  });

  it('keeps running past 180s while WS viewers are connected and pauses 180s after last leaves in viewer-driven mode', async (t) => {
    process.env.SIMULATOR_MODE = 'viewer-driven';
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });

    setViewerCount('demo', 1);
    touchSimulator('demo');
    await flushMicrotasks();
    await flushMicrotasks();

    // Advance well beyond 180s while viewer is connected -> never pauses.
    t.mock.timers.tick(240000);
    await flushMicrotasks();
    assert.equal(isSimulatorRunning('demo'), true);

    // Last viewer leaves -> stays alive until 180s idle deadline expires.
    setViewerCount('demo', 0);
    assert.equal(isSimulatorRunning('demo'), true);

    t.mock.timers.tick(177000);
    await flushMicrotasks();
    assert.equal(isSimulatorRunning('demo'), true);

    t.mock.timers.tick(3000);
    await flushMicrotasks();
    assert.equal(isSimulatorRunning('demo'), false);
  });

  it('does not start when SIMULATOR_ENABLED=false', () => {
    process.env.SIMULATOR_ENABLED = 'false';
    assert.equal(startSimulator('demo'), null);
    assert.equal(touchSimulator('demo'), null);
    assert.equal(stopSimulator('demo'), false);
    assert.equal(isSimulatorRunning('demo'), false);
  });

  it('defaults to always-live mode, never pauses at 0 viewers, survives DB errors, and omits 10s cycle pause', async (t) => {
    assert.equal(getSimulatorMode(), 'always-live');
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });

    // Start in always-live mode with 0 viewers connected.
    startSimulator('demo');
    await flushMicrotasks();
    await flushMicrotasks();
    assert.deepEqual(insertedSeqs, [1]);

    // Advance past 180s (65 x 3s = 195s) with zero viewers -> never pauses in always-live mode.
    for (let i = 0; i < 65; i += 1) {
      t.mock.timers.tick(3000);
      await flushMicrotasks();
      await flushMicrotasks();
    }
    assert.equal(isSimulatorRunning('demo'), true);
    const countAfter195s = insertedSeqs.length;
    assert.equal(countAfter195s, 66);

    // Survives transient DB failures cleanly without stopping the interval.
    const realQuery = pool.query;
    pool.query = async () => {
      throw new Error('temporary db error');
    };
    t.mock.timers.tick(3000);
    await flushMicrotasks();
    assert.equal(isSimulatorRunning('demo'), true);

    pool.query = realQuery;
    t.mock.timers.tick(3000);
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(insertedSeqs.length, countAfter195s + 1);
  });
});
