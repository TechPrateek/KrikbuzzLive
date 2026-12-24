const WebSocket = require('ws');

const rawUrl = process.argv[2] || 'ws://localhost:4000';
const clientCount = Number(process.argv[3] || 50);
const DURATION_MS = 30000;

if (!Number.isInteger(clientCount) || clientCount < 1) {
  console.error('Invalid client count:', process.argv[3]);
  process.exit(1);
}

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

async function main() {
  const { httpBase, wsBase } = buildUrls(rawUrl);

  // Start from current lastSeq so all N clients test live fan-out rather than full history replay.
  const res = await fetch(`${httpBase}/api/matches/demo/balls?since=0`);
  if (!res.ok) {
    throw new Error(`Failed to fetch initial balls: HTTP ${res.status}`);
  }
  const data = await res.json();
  const startSeq = data.balls.length ? data.balls[data.balls.length - 1].seq : 0;

  const safeStartSeq = Number(startSeq);
  const targetUrl = `${wsBase}?matchId=demo&since=${safeStartSeq}`;
  console.log(`Opening ${clientCount} clients to ${String(targetUrl).replace(/[\r\n]/g, '')} for ${DURATION_MS / 1000}s...`);

  const seqTimes = new Map(); // seq -> number[]
  const orderingErrors = [];
  const connectionErrors = [];
  let acceptNewSeqs = true;
  const knownSeqs = new Set();

  const clients = Array.from({ length: clientCount }, (_, idx) => {
    const ws = new WebSocket(targetUrl);
    let prevSeq = startSeq;

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (err) {
        orderingErrors.push(`client ${idx}: invalid JSON`);
        return;
      }

      if (msg.type !== 'ball') {
        return;
      }

      if (!acceptNewSeqs && !knownSeqs.has(msg.seq)) {
        return;
      }
      knownSeqs.add(msg.seq);

      if (msg.seq !== prevSeq + 1) {
        orderingErrors.push(`client ${idx}: expected seq ${prevSeq + 1}, got ${msg.seq}`);
      }
      prevSeq = msg.seq;

      let times = seqTimes.get(msg.seq);
      if (!times) {
        times = [];
        seqTimes.set(msg.seq, times);
      }
      times.push(Date.now());
    });

    ws.on('error', (err) => {
      connectionErrors.push(`client ${idx}: ${err.message}`);
    });

    return ws;
  });

  await new Promise((resolve) => setTimeout(resolve, DURATION_MS));
  acceptNewSeqs = false;
  // Brief grace period so any ball already mid-fanout finishes reaching all clients.
  await new Promise((resolve) => setTimeout(resolve, 300));

  for (const ws of clients) {
    ws.close();
  }

  const seqs = Array.from(seqTimes.keys()).sort((a, b) => a - b);
  let allPassed = true;
  const failures = [];

  if (connectionErrors.length > 0) {
    allPassed = false;
    failures.push(...connectionErrors.slice(0, 5));
  }
  if (orderingErrors.length > 0) {
    allPassed = false;
    failures.push(...orderingErrors.slice(0, 5));
  }
  if (seqs.length === 0) {
    allPassed = false;
    failures.push('No ball messages received during test window');
  }

  for (const seq of seqs) {
    const times = seqTimes.get(seq);
    const minT = Math.min(...times);
    const maxT = Math.max(...times);
    const spread = maxT - minT;
    console.log(`seq ${seq}: ${times.length}/${clientCount} clients, max spread ${spread} ms`);

    if (times.length !== clientCount) {
      allPassed = false;
      failures.push(`seq ${seq}: received by ${times.length}/${clientCount} clients`);
    }
    if (spread > 1000) {
      allPassed = false;
      failures.push(`seq ${seq}: spread ${spread} ms exceeded 1000 ms`);
    }
  }

  if (allPassed) {
    console.log(`PASS (${seqs.length} balls fanned out to ${clientCount} clients in order <= 1000 ms)`);
    process.exit(0);
  } else {
    console.error('FAIL:', failures.join('; '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('FAIL:', err.message);
  process.exit(1);
});
