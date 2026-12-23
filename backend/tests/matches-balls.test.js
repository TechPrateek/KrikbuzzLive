const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../src/db');
const app = require('../src/app');

describe('GET /api/matches/:id/balls (?last and ?since)', () => {
  const sampleBalls = Array.from({ length: 10 }, (_, idx) => ({
    seq: idx + 1,
    match_id: 'demo',
    cycle: 1,
    innings: 1,
    over: Math.floor(idx / 6),
    ball_in_over: (idx % 6) + 1,
    batter: 'Rohit Sharma',
    bowler: 'Mitchell Starc',
    runs: 1,
    extra_type: null,
    extra_runs: 0,
    is_wicket: false,
    is_legal: true,
    commentary: null,
    created_at: '2026-12-22T00:00:00.000Z',
  }));

  let originalQuery;
  let originalSimEnv;
  let server;
  let baseUrl;

  before(async () => {
    originalQuery = pool.query;
    originalSimEnv = process.env.SIMULATOR_ENABLED;
    process.env.SIMULATOR_ENABLED = 'false';
    pool.query = async (sql, params = []) => {
      if (sql.includes('FROM matches WHERE id = $1')) {
        if (params[0] === 'demo') {
          return { rows: [{ id: 'demo', team_a: 'India', team_b: 'Australia', status: 'live' }] };
        }
        return { rows: [] };
      }
      if (sql.includes('ORDER BY seq DESC') && sql.includes('LIMIT $2')) {
        const limit = params[1];
        return { rows: sampleBalls.slice(-limit) };
      }
      if (sql.includes('seq > $2')) {
        const since = params[1];
        return { rows: sampleBalls.filter((b) => b.seq > since) };
      }
      return { rows: [] };
    };

    await new Promise((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    pool.query = originalQuery;
    if (originalSimEnv === undefined) {
      delete process.env.SIMULATOR_ENABLED;
    } else {
      process.env.SIMULATOR_ENABLED = originalSimEnv;
    }
    await new Promise((resolve) => server.close(resolve));
  });

  it('returns the last N balls in ascending seq order', async () => {
    const res = await fetch(`${baseUrl}/api/matches/demo/balls?last=3`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(
      data.balls.map((b) => b.seq),
      [8, 9, 10]
    );
  });

  it('gives last priority over since when both are provided', async () => {
    const res = await fetch(`${baseUrl}/api/matches/demo/balls?last=2&since=999`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(
      data.balls.map((b) => b.seq),
      [9, 10]
    );
  });

  it('rejects invalid last values with 400', async () => {
    for (const bad of ['0', '201', '-1', 'abc', '']) {
      const res = await fetch(`${baseUrl}/api/matches/demo/balls?last=${encodeURIComponent(bad)}`);
      assert.equal(res.status, 400);
    }
  });

  it('preserves existing since behavior and validation', async () => {
    const res = await fetch(`${baseUrl}/api/matches/demo/balls?since=7`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(
      data.balls.map((b) => b.seq),
      [8, 9, 10]
    );

    const badRes = await fetch(`${baseUrl}/api/matches/demo/balls?since=xyz`);
    assert.equal(badRes.status, 400);
  });

  it('returns 404 for unknown match', async () => {
    const res = await fetch(`${baseUrl}/api/matches/unknown/balls?last=5`);
    assert.equal(res.status, 404);
  });
});
