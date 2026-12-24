const WebSocket = require('ws');

const rawUrl = process.argv[2] || 'ws://localhost:4000';

const ALLOWED_TEST_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  'krikbuzzlive-n72c.onrender.com',
]);

function buildUrls(input) {
  const parsed = new URL(input);
  if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Unsupported URL protocol');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_TEST_HOSTS.has(hostname) && process.env.ALLOW_CUSTOM_TEST_HOST !== 'true') {
    throw new Error(`Disallowed test host: ${hostname.replace(/[\r\n]/g, '')}`);
  }
  const httpProtocol = parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'https:' : 'http:';
  const wsProtocol = parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const httpBase = `${httpProtocol}//${parsed.host}`;
  const wsPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '/ws';
  const wsBase = `${wsProtocol}//${parsed.host}${wsPath}`;
  return { httpBase, wsBase };
}

function collectBalls(wsUrl, { targetCount, minSeqExclusive, timeoutMs = 25000 }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const balls = [];
    let helloLastSeq = null;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        ws.terminate();
        reject(new Error(`Timed out waiting for balls at ${wsUrl} (got ${balls.length})`));
      }
    }, timeoutMs);

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'hello') {
        helloLastSeq = msg.lastSeq;
        return;
      }
      if (msg.type !== 'ball') {
        return;
      }
      balls.push(msg.seq);

      const need = typeof targetCount === 'function'
        ? targetCount(helloLastSeq)
        : targetCount;

      if (!settled && balls.length >= need && msg.seq > minSeqExclusive) {
        settled = true;
        clearTimeout(timer);
        ws.close();
        resolve({ balls, helloLastSeq });
      }
    });

    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function main() {
  const { httpBase, wsBase } = buildUrls(rawUrl);

  const res = await fetch(`${httpBase}/api/matches/demo/balls?since=0`);
  if (!res.ok) {
    throw new Error(`Failed to fetch initial balls: HTTP ${res.status}`);
  }
  const data = await res.json();
  const startSeq = data.balls.length ? data.balls[data.balls.length - 1].seq : 0;

  console.log(`1) Connecting with since=${Number(startSeq)}, waiting for 3 live balls...`);
  const phase1 = await collectBalls(`${wsBase}?matchId=demo&since=${startSeq}`, {
    targetCount: 3,
    minSeqExclusive: startSeq,
  });

  for (let i = 0; i < phase1.balls.length; i += 1) {
    const expected = startSeq + 1 + i;
    if (phase1.balls[i] !== expected) {
      throw new Error(`Initial stream mismatch: expected ${expected}, got ${phase1.balls[i]}`);
    }
  }

  const lastSeenSeq = phase1.balls[phase1.balls.length - 1];
  console.log(`2) Received ${phase1.balls.join(', ')}. Keeping one observer connected and disconnecting primary client for 10s...`);

  // Keep a passive observer socket connected so the viewer-driven simulator continues producing balls during the 10s gap.
  const observer = new WebSocket(`${wsBase}?matchId=demo&since=${lastSeenSeq}`);
  await new Promise((resolve, reject) => {
    observer.once('open', resolve);
    observer.once('error', reject);
  });

  await new Promise((resolve) => setTimeout(resolve, 10000));

  console.log(`3) Reconnecting with since=${lastSeenSeq}...`);
  let phase2;
  try {
    phase2 = await collectBalls(`${wsBase}?matchId=demo&since=${lastSeenSeq}`, {
      // Wait for all missed balls plus at least 2 live balls after hello.lastSeq.
      targetCount: (helloLastSeq) => {
        const missed = helloLastSeq !== null ? Math.max(0, helloLastSeq - lastSeenSeq) : 3;
        return missed + 2;
      },
      minSeqExclusive: lastSeenSeq,
    });
  } finally {
    observer.close();
  }

  const reconnectedSeqs = phase2.balls;
  if (reconnectedSeqs[0] !== lastSeenSeq + 1) {
    throw new Error(`Gap on reconnect: expected first seq ${lastSeenSeq + 1}, got ${reconnectedSeqs[0]}`);
  }

  for (let i = 1; i < reconnectedSeqs.length; i += 1) {
    if (reconnectedSeqs[i] !== reconnectedSeqs[i - 1] + 1) {
      throw new Error(
        `Out-of-order or duplicate/gap after reconnect: ${reconnectedSeqs[i - 1]} -> ${reconnectedSeqs[i]}`
      );
    }
  }

  const missedCount = phase2.helloLastSeq - lastSeenSeq;
  const lastReconnected = reconnectedSeqs[reconnectedSeqs.length - 1];
  if (missedCount < 1 || lastReconnected <= phase2.helloLastSeq) {
    throw new Error(
      `Expected missed replay + live balls (hello.lastSeq=${phase2.helloLastSeq}, received=${reconnectedSeqs.join(',')})`
    );
  }

  console.log(
    `PASS (replayed ${missedCount} missed balls + live balls seamlessly: ${reconnectedSeqs.join(', ')})`
  );
  process.exit(0);
}

main().catch((err) => {
  console.error('FAIL:', err.message);
  process.exit(1);
});
