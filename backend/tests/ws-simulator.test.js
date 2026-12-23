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

describe('WebSocket viewer-driven simulator pause/resume and health check', () => {
  let originalQuery;
  let originalSimEnv;
  let server;
  let baseUrl;
  let wsBaseUrl;
  let queryCount = 0;

  before(async () => {
    originalQuery = pool.query;
    originalSimEnv = process.env.SIMULATOR_ENABLED;
    delete process.env.SIMULATOR_ENABLED;

    pool.query = async (sql, params = []) => {
      queryCount += 1;
      if (sql.includes('SELECT id FROM matches WHERE id = $1')) {
        return { rows: params[0] === 'demo' ? [{ id: 'demo' }] : [] };
      }
      if (sql.includes('last_seq')) {
        return { rows: [{ last_seq: 5 }] };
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

  afterEach(() => {
    stopAllSimulators();
  });

  after(async () => {
    stopAllSimulators();
    pool.query = originalQuery;
    if (originalSimEnv === undefined) {
      delete process.env.SIMULATOR_ENABLED;
    } else {
      process.env.SIMULATOR_ENABLED = originalSimEnv;
    }
    await new Promise((resolve) => server.close(resolve));
  });

  it('does not query DB on /api/health', async () => {
    const beforeCount = queryCount;
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
    assert.equal(queryCount, beforeCount);
  });

  it('starts simulator on first viewer, keeps running until last viewer leaves, and resumes on reconnect', async () => {
    assert.equal(isSimulatorRunning('demo'), false);

    const { ws: ws1, firstMsg: hello1 } = await openWs(`${wsBaseUrl}?matchId=demo&since=5`);
    assert.equal(hello1.type, 'hello');
    assert.equal(isSimulatorRunning('demo'), true);

    const { ws: ws2 } = await openWs(`${wsBaseUrl}?matchId=demo&since=5`);
    assert.equal(isSimulatorRunning('demo'), true);

    await closeWs(ws1);
    assert.equal(isSimulatorRunning('demo'), true);

    await closeWs(ws2);
    // Allow close handler microtask/tick to settle.
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(isSimulatorRunning('demo'), false);

    const { ws: ws3, firstMsg: hello3 } = await openWs(`${wsBaseUrl}?matchId=demo&since=5`);
    assert.equal(hello3.type, 'hello');
    assert.equal(isSimulatorRunning('demo'), true);

    await closeWs(ws3);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(isSimulatorRunning('demo'), false);
  });
});
