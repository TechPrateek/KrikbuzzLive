const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { WebSocket } = require('ws');
const pool = require('../src/db');
const app = require('../src/app');
const { attachWebSocketHub } = require('../src/ws/hub');
const { isSimulatorRunning, stopAllSimulators } = require('../src/services/simulator');

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('message', (raw) => resolve({ ws, firstMsg: JSON.parse(raw.toString()) }));
    ws.once('error', reject);
  });
}

function closeWs(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    ws.once('close', resolve);
    ws.close();
  });
}

describe('REST touch, WebSocket viewers, and /api/health', () => {
  let originalQuery;
  let originalConnect;
  let originalSimEnv;
  let originalCommEnv;
  let server;
  let baseUrl;
  let wsBaseUrl;
  let queryCount = 0;

  before(async () => {
    originalQuery = pool.query;
    originalConnect = pool.connect;
    originalSimEnv = process.env.SIMULATOR_ENABLED;
    originalCommEnv = process.env.COMMENTARY_ENABLED;
    delete process.env.SIMULATOR_ENABLED;
    process.env.COMMENTARY_ENABLED = 'false';

    pool.connect = async () => ({
      query: (sql, params) => pool.query(sql, params),
      release() {},
    });

    pool.query = async (sql, params = []) => {
      queryCount += 1;
      if (sql.includes('FROM matches ORDER BY')) {
        return { rows: [{ id: 'demo', team_a: 'India', team_b: 'Australia', status: 'live' }] };
      }
      if (sql.includes('SELECT id FROM matches WHERE id = $1')) {
        return { rows: params[0] === 'demo' ? [{ id: 'demo' }] : [] };
      }
      if (sql.includes('FROM matches WHERE id = $1')) {
        return { rows: params[0] === 'demo' ? [{ id: 'demo', team_a: 'India', team_b: 'Australia', status: 'live' }] : [] };
      }
      if (sql.includes('last_seq')) {
        return { rows: [{ last_seq: 5 }] };
      }
      if (sql.includes('MAX(seq)')) {
        return { rows: [{ max_seq: 5, max_cycle: 1 }] };
      }
      if (sql.includes('MAX(cycle)')) {
        return { rows: [{ current_cycle: 1 }] };
      }
      if (sql.includes('INSERT INTO balls')) {
        return {
          rows: [
            {
              seq: params[1],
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

    server = http.createServer(app);
    attachWebSocketHub(server);
    await new Promise((resolve) => {
      server.listen(0, () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        wsBaseUrl = `ws://127.0.0.1:${port}/ws`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    stopAllSimulators();
    await new Promise((resolve) => setImmediate(resolve));
  });

  after(async () => {
    stopAllSimulators();
    await new Promise((resolve) => setTimeout(resolve, 25));
    pool.query = originalQuery;
    pool.connect = originalConnect;
    if (originalSimEnv === undefined) {
      delete process.env.SIMULATOR_ENABLED;
    } else {
      process.env.SIMULATOR_ENABLED = originalSimEnv;
    }
    if (originalCommEnv === undefined) {
      delete process.env.COMMENTARY_ENABLED;
    } else {
      process.env.COMMENTARY_ENABLED = originalCommEnv;
    }
    await new Promise((resolve) => server.close(resolve));
  });

  it('does not start simulator or query DB on /api/health', async () => {
    assert.equal(isSimulatorRunning('demo'), false);
    const beforeCount = queryCount;
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
    assert.equal(queryCount, beforeCount);
    assert.equal(isSimulatorRunning('demo'), false);
  });

  it('starts the simulator on match REST calls', async () => {
    for (const path of ['/api/matches', '/api/matches/demo/balls?last=5', '/api/matches/demo/scorecard']) {
      stopAllSimulators();
      assert.equal(isSimulatorRunning('demo'), false);
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 200);
      assert.equal(isSimulatorRunning('demo'), true);
    }
  });

  it('keeps simulator alive on WS connect and does not pause immediately when last viewer leaves', async () => {
    assert.equal(isSimulatorRunning('demo'), false);

    const { ws: ws1, firstMsg: hello1 } = await openWs(`${wsBaseUrl}?matchId=demo&since=5`);
    assert.equal(hello1.type, 'hello');
    assert.equal(isSimulatorRunning('demo'), true);

    await closeWs(ws1);
    await new Promise((r) => setTimeout(r, 25));
    // Stays running until the 180s idle deadline expires rather than stopping immediately.
    assert.equal(isSimulatorRunning('demo'), true);
  });
});
