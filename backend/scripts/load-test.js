const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

function parseArgs(argv) {
  const opts = {
    url: 'http://localhost:4000',
    clients: 50,
    duration: 60,
    reconnectClients: null,
    reconnectWait: 16,
    aiCheck: false,
    jsonOut: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (arg === '--clients' && argv[i + 1]) {
      opts.clients = Number(argv[++i]);
    } else if (arg === '--duration' && argv[i + 1]) {
      opts.duration = Number(argv[++i]);
    } else if (arg === '--reconnect-clients' && argv[i + 1]) {
      opts.reconnectClients = Number(argv[++i]);
    } else if (arg === '--reconnect-wait' && argv[i + 1]) {
      opts.reconnectWait = Number(argv[++i]);
    } else if (arg === '--ai-check') {
      opts.aiCheck = true;
    } else if (arg === '--json-out' && argv[i + 1]) {
      opts.jsonOut = argv[++i];
    }
  }

  if (opts.reconnectClients === null) {
    opts.reconnectClients = opts.clients >= 10 && opts.duration >= 35 ? 5 : 0;
  }

  if (!Number.isInteger(opts.clients) || opts.clients < 1) {
    throw new Error(`Invalid --clients value: ${opts.clients}`);
  }
  if (!Number.isFinite(opts.duration) || opts.duration < 5) {
    throw new Error(`Invalid --duration value: ${opts.duration}`);
  }
  return opts;
}

function buildUrls(input) {
  const parsed = new URL(input);
  const httpProtocol =
    parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'https:' : 'http:';
  const wsProtocol = httpProtocol === 'https:' ? 'wss:' : 'ws:';
  const httpBase = `${httpProtocol}//${parsed.host}`;
  const wsPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '/ws';
  const wsBase = `${wsProtocol}//${parsed.host}${wsPath}`;
  return { httpBase, wsBase };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx];
}

function summarizeNumbers(values) {
  if (!values.length) {
    return { count: 0, min: null, avg: null, median: null, p95: null, p99: null, max: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, n) => acc + n, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(1)),
    avg: Number((sum / sorted.length).toFixed(1)),
    median: Number(percentile(sorted, 50).toFixed(1)),
    p95: Number(percentile(sorted, 95).toFixed(1)),
    p99: Number(percentile(sorted, 99).toFixed(1)),
    max: Number(sorted[sorted.length - 1].toFixed(1)),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function measurePingRtt(ws) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    const t0 = Date.now();
    ws.once('pong', () => {
      clearTimeout(timer);
      resolve(Date.now() - t0);
    });
    try {
      ws.ping();
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

function connectClient({ idx, wsBase, since, onMessage, onError, onUnexpectedClose }) {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const ws = new WebSocket(`${wsBase}?matchId=demo&since=${since}`);
    let settled = false;
    let openMs = null;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        ws.terminate();
        reject(new Error(`Client ${idx} timed out connecting`));
      }
    }, 20000);

    ws.on('open', () => {
      openMs = Date.now();
    });

    ws.on('message', async (raw) => {
      const recvMs = Date.now();
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'hello' && !settled) {
        settled = true;
        clearTimeout(timeout);
        const pingRttMs = await measurePingRtt(ws);
        const oneWayMs = pingRttMs !== null ? pingRttMs / 2 : 0;
        const offsetEstimateMs =
          typeof msg.serverTimeMs === 'number'
            ? msg.serverTimeMs - (recvMs - oneWayMs)
            : null;
        resolve({
          idx,
          ws,
          connectMs: (openMs || recvMs) - startMs,
          helloMs: recvMs - startMs,
          pingRttMs,
          helloLastSeq: msg.lastSeq,
          offsetEstimateMs,
        });
      }

      onMessage(idx, msg, recvMs);
    });

    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(err);
      } else {
        onError(idx, err);
      }
    });

    ws.on('close', (code, reason) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`Client ${idx} closed before ready (${code}: ${reason})`));
      } else {
        onUnexpectedClose(idx, code, String(reason || ''));
      }
    });
  });
}

async function runAiCheck(httpBase) {
  const result = { attempted: true, ask: null, chat: null, error: null };
  try {
    const tAsk = Date.now();
    const askRes = await fetch(`${httpBase}/api/matches/demo/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'What is the current score?' }),
    });
    const askJson = await askRes.json().catch(() => ({}));
    result.ask = { status: askRes.status, ms: Date.now() - tAsk, answer: askJson.answer || null };

    const loginRes = await fetch(`${httpBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'fan@krikbuzz.test', password: 'Fan@123' }),
    });
    if (loginRes.ok) {
      const { token } = await loginRes.json();
      const tChat = Date.now();
      const chatRes = await fetch(`${httpBase}/api/matches/demo/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text: 'Great match by both teams!' }),
      });
      const chatJson = await chatRes.json().catch(() => ({}));
      result.chat = {
        status: chatRes.status,
        ms: Date.now() - tChat,
        error: chatJson.error || null,
      };
    }
  } catch (err) {
    result.error = err.message;
  }
  return result;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { httpBase, wsBase } = buildUrls(opts.url);

  console.log(`Target: ${httpBase} (${opts.clients} WS clients, ${opts.duration}s window)`);

  // Fetch recent ball seq so initial handshake tests live fan-out instead of replaying old history.
  const initRes = await fetch(`${httpBase}/api/matches/demo/balls?last=5`);
  if (!initRes.ok) {
    throw new Error(`Initial /balls?last=5 failed: HTTP ${initRes.status}`);
  }
  const initJson = await initRes.json();
  const initialSeq = initJson.balls.length
    ? initJson.balls[initJson.balls.length - 1].seq
    : 0;

  const clientStates = new Map();
  const perBall = new Map();
  const auxiliaryCounts = { hello: 0, commentary: 0, leaderboard: 0, chat: 0 };
  const unexpectedDisconnects = [];
  const errors = [];
  let measurementStartSeq = initialSeq;
  let collectingLive = false;
  let abortedReason = null;

  function initClientRecord(idx) {
    clientStates.set(idx, {
      ws: null,
      intentionalClose: false,
      pausedDuringReconnect: false,
      lastSeq: initialSeq,
      seenLiveSeqs: new Set(),
      liveOrderingErrors: [],
      duplicates: 0,
      reconnectRuns: [],
    });
  }

  for (let i = 0; i < opts.clients; i += 1) {
    initClientRecord(i);
  }

  function handleMessage(idx, msg, recvMs) {
    if (msg.type === 'hello') {
      auxiliaryCounts.hello += 1;
      return;
    }
    if (msg.type === 'commentary' || msg.type === 'leaderboard' || msg.type === 'chat') {
      auxiliaryCounts[msg.type] += 1;
      return;
    }
    if (msg.type !== 'ball') {
      return;
    }

    const st = clientStates.get(idx);
    if (!st) return;

    // Handle active reconnect verification window separately for paused clients.
    const activeReconnect = st.reconnectRuns.find((r) => r.collecting);
    if (activeReconnect) {
      activeReconnect.received.push({ seq: msg.seq, recvMs });
      if (msg.seq > st.lastSeq) {
        st.lastSeq = msg.seq;
      }
      return;
    }

    if (!collectingLive || msg.seq <= measurementStartSeq) {
      if (msg.seq > st.lastSeq) st.lastSeq = msg.seq;
      return;
    }

    if (st.seenLiveSeqs.has(msg.seq)) {
      st.duplicates += 1;
    } else {
      st.seenLiveSeqs.add(msg.seq);
    }

    if (msg.seq !== st.lastSeq + 1 && st.lastSeq > measurementStartSeq) {
      st.liveOrderingErrors.push(`expected ${st.lastSeq + 1}, got ${msg.seq}`);
    }
    if (msg.seq > st.lastSeq) {
      st.lastSeq = msg.seq;
    }

    let entry = perBall.get(msg.seq);
    if (!entry) {
      // Snapshot how many clients are actively connected (not intentionally disconnected).
      let expectedClients = 0;
      for (const c of clientStates.values()) {
        if (!c.pausedDuringReconnect) expectedClients += 1;
      }
      entry = {
        seq: msg.seq,
        publishedAtMs: typeof msg.publishedAtMs === 'number' ? msg.publishedAtMs : null,
        createdAtMs: msg.created_at ? Date.parse(msg.created_at) : null,
        expectedClients,
        receives: [],
      };
      perBall.set(msg.seq, entry);
    }
    entry.receives.push({ idx, recvMs });
  }

  function handleError(idx, err) {
    errors.push(`client ${idx}: ${err.message}`);
  }

  function handleUnexpectedClose(idx, code, reason) {
    const st = clientStates.get(idx);
    if (!st || st.intentionalClose) return;
    unexpectedDisconnects.push({ idx, code, reason, at: new Date().toISOString() });
    if (unexpectedDisconnects.length > Math.ceil(opts.clients * 0.5)) {
      abortedReason = 'Over 50% of clients disconnected unexpectedly; stopping safely.';
    }
  }

  // Open clients in small staggered waves of 10 so TLS handshakes don't spike locally.
  const connMetrics = [];
  for (let start = 0; start < opts.clients; start += 10) {
    const end = Math.min(opts.clients, start + 10);
    const wave = [];
    for (let i = start; i < end; i += 1) {
      wave.push(
        connectClient({
          idx: i,
          wsBase,
          since: initialSeq,
          onMessage: handleMessage,
          onError: handleError,
          onUnexpectedClose: handleUnexpectedClose,
        })
      );
    }
    const settledWave = await Promise.allSettled(wave);
    for (const outcome of settledWave) {
      if (outcome.status === 'fulfilled') {
        const res = outcome.value;
        const st = clientStates.get(res.idx);
        st.ws = res.ws;
        st.lastSeq = Math.max(initialSeq, res.helloLastSeq || initialSeq);
        connMetrics.push(res);
      } else {
        errors.push(outcome.reason.message);
      }
    }
  }

  const failedConnects = opts.clients - connMetrics.length;
  console.log(
    `Connected ${connMetrics.length}/${opts.clients} clients (connect avg ${
      summarizeNumbers(connMetrics.map((m) => m.connectMs)).avg
    } ms).`
  );

  if (failedConnects > Math.ceil(opts.clients * 0.25)) {
    for (const st of clientStates.values()) {
      if (st.ws) {
        st.intentionalClose = true;
        st.ws.close();
      }
    }
    throw new Error(`Aborted: ${failedConnects}/${opts.clients} clients failed to connect`);
  }

  const helloSeqs = connMetrics.map((m) => m.helloLastSeq).filter((n) => Number.isInteger(n));
  measurementStartSeq = helloSeqs.length ? Math.max(...helloSeqs) : initialSeq;
  for (const st of clientStates.values()) {
    st.lastSeq = measurementStartSeq;
  }

  // Estimate clock offset (serverMinusClient) using post-TLS WS ping RTT and hello.serverTimeMs.
  const offsets = connMetrics.map((m) => m.offsetEstimateMs).filter((n) => n !== null);
  const pingRtts = connMetrics.map((m) => m.pingRttMs).filter((n) => n !== null);
  const offsetSummary = summarizeNumbers(offsets);
  const rttSummary = summarizeNumbers(pingRtts);
  const clockOffsetMs = offsetSummary.median !== null ? offsetSummary.median : 0;
  const offsetUncertaintyMs = rttSummary.median !== null ? Number((rttSummary.median / 2).toFixed(1)) : null;

  collectingLive = true;
  const safeDurationSec = Number(opts.duration);
  console.log(`Measuring live fan-out from seq > ${Number(measurementStartSeq)} for ${safeDurationSec}s...`);

  const testStartMs = Date.now();
  const reconnectCount = Math.min(opts.reconnectClients, Math.max(0, connMetrics.length - 1));
  const reconnectIndices = Array.from({ length: reconnectCount }, (_, i) => i);

  // Wait ~12s before disconnecting the selected subset for reconnect testing.
  let reconnectResults = [];
  let aiCheckResult = null;
  const aiTargetDelayMs = Math.min(8000, Math.floor(opts.duration * 250));

  const reconnectPromise = (async () => {
    if (reconnectIndices.length === 0) return;
    await sleep(12000);
    if (abortedReason) return;

    const pauseSnapshots = [];
    for (const idx of reconnectIndices) {
      const st = clientStates.get(idx);
      if (!st || !st.ws) continue;
      st.pausedDuringReconnect = true;
      st.intentionalClose = true;
      pauseSnapshots.push({ idx, resumeSeq: st.lastSeq });
      st.ws.close();
      st.ws = null;
    }
    console.log(
      `Disconnected ${pauseSnapshots.length} clients for ${opts.reconnectWait}s reconnect test...`
    );

    await sleep(opts.reconnectWait * 1000);
    if (abortedReason) return;

    for (const item of pauseSnapshots) {
      const st = clientStates.get(item.idx);
      const runRecord = {
        idx: item.idx,
        resumeSeq: item.resumeSeq,
        collecting: true,
        received: [],
        helloLastSeq: null,
      };
      st.reconnectRuns.push(runRecord);
      st.intentionalClose = false;

      const reconnected = await connectClient({
        idx: item.idx,
        wsBase,
        since: item.resumeSeq,
        onMessage: handleMessage,
        onError: handleError,
        onUnexpectedClose: handleUnexpectedClose,
      });
      st.ws = reconnected.ws;
      runRecord.helloLastSeq = reconnected.helloLastSeq;
    }

    // Observe ~7s after reconnecting so both missed replay and subsequent live deliveries arrive.
    await sleep(7000);

    for (const item of pauseSnapshots) {
      const st = clientStates.get(item.idx);
      const runRecord = st.reconnectRuns[st.reconnectRuns.length - 1];
      runRecord.collecting = false;
      st.pausedDuringReconnect = false;

      const seqs = runRecord.received.map((r) => r.seq);
      const expectedFirst = runRecord.resumeSeq + 1;
      const missedCount =
        runRecord.helloLastSeq !== null
          ? Math.max(0, runRecord.helloLastSeq - runRecord.resumeSeq)
          : 0;
      let orderedOk = seqs.length >= missedCount && (seqs.length === 0 || seqs[0] === expectedFirst);
      let duplicateCount = 0;
      const seen = new Set();

      for (let i = 0; i < seqs.length; i += 1) {
        if (seen.has(seqs[i])) duplicateCount += 1;
        seen.add(seqs[i]);
        if (i > 0 && seqs[i] !== seqs[i - 1] + 1) {
          orderedOk = false;
        }
      }

      // Restore per-client live tracking cursor seamlessly from last replayed/live seq.
      if (seqs.length > 0) {
        st.lastSeq = seqs[seqs.length - 1];
      }

      // Wait ~4s after initial 5-client recovery, then test a second reconnect across an active ball.
      reconnectResults.push({
        clientIdx: item.idx,
        phase: '5-client-batch',
        resumeFromSeq: runRecord.resumeSeq,
        helloLastSeq: runRecord.helloLastSeq,
        missedBallsExpected: missedCount,
        totalReceivedAfterReconnect: seqs.length,
        firstSeqReceived: seqs[0] ?? null,
        lastSeqReceived: seqs[seqs.length - 1] ?? null,
        orderedNoGaps: orderedOk && duplicateCount === 0,
        duplicates: duplicateCount,
      });
    }

    // Second reconnect verification on client 0 if enough time remains in window.
    const remainingMs = opts.duration * 1000 - (Date.now() - testStartMs);
    if (remainingMs >= 12000 && clientStates.get(0)?.ws) {
      const st0 = clientStates.get(0);
      st0.pausedDuringReconnect = true;
      st0.intentionalClose = true;
      const secondResumeSeq = st0.lastSeq;
      st0.ws.close();
      st0.ws = null;
      await sleep(4500);
      if (!abortedReason) {
        const run2 = {
          idx: 0,
          resumeSeq: secondResumeSeq,
          collecting: true,
          received: [],
          helloLastSeq: null,
        };
        st0.reconnectRuns.push(run2);
        st0.intentionalClose = false;
        const rc2 = await connectClient({
          idx: 0,
          wsBase,
          since: secondResumeSeq,
          onMessage: handleMessage,
          onError: handleError,
          onUnexpectedClose: handleUnexpectedClose,
        });
        st0.ws = rc2.ws;
        run2.helloLastSeq = rc2.helloLastSeq;
        await sleep(4500);
        run2.collecting = false;
        st0.pausedDuringReconnect = false;
        const seqs2 = run2.received.map((r) => r.seq);
        const missed2 =
          run2.helloLastSeq !== null ? Math.max(0, run2.helloLastSeq - secondResumeSeq) : 0;
        let ok2 = seqs2.length >= missed2 && (seqs2.length === 0 || seqs2[0] === secondResumeSeq + 1);
        const seen2 = new Set();
        let dup2 = 0;
        for (let j = 0; j < seqs2.length; j += 1) {
          if (seen2.has(seqs2[j])) dup2 += 1;
          seen2.add(seqs2[j]);
          if (j > 0 && seqs2[j] !== seqs2[j - 1] + 1) ok2 = false;
        }
        if (seqs2.length > 0) st0.lastSeq = seqs2[seqs2.length - 1];
        reconnectResults.push({
          clientIdx: 0,
          phase: 'second-reconnect',
          resumeFromSeq: secondResumeSeq,
          helloLastSeq: run2.helloLastSeq,
          missedBallsExpected: missed2,
          totalReceivedAfterReconnect: seqs2.length,
          firstSeqReceived: seqs2[0] ?? null,
          lastSeqReceived: seqs2[seqs2.length - 1] ?? null,
          orderedNoGaps: ok2 && dup2 === 0,
          duplicates: dup2,
        });
      }
    }
  })();

  const aiPromise = (async () => {
    if (!opts.aiCheck) return;
    await sleep(aiTargetDelayMs);
    if (!abortedReason) {
      aiCheckResult = await runAiCheck(httpBase);
    }
  })();

  // Poll until full duration elapses or abort triggered.
  const isAborted = () => Boolean(abortedReason);
  const deadlineMs = testStartMs + opts.duration * 1000;
  for (let tick = 0; tick < Math.ceil((opts.duration * 1000) / 500) + 1; tick += 1) {
    if (Date.now() >= deadlineMs || isAborted()) {
      break;
    }
    await sleep(500);
  }

  await reconnectPromise;
  await aiPromise;

  // Brief settle so any in-flight fan-out finishes before stopping.
  await sleep(400);
  collectingLive = false;

  for (const st of clientStates.values()) {
    if (st.ws) {
      st.intentionalClose = true;
      st.ws.close();
    }
  }

  // Analyze per-ball delivery metrics.
  const ballSeqs = Array.from(perBall.keys()).sort((a, b) => a - b);
  const perBallSummary = [];
  const spreadValues = [];
  const rawLatencyValues = [];
  const adjustedLatencyValues = [];
  const ballIntervalsMs = [];

  let totalExpectedMessages = 0;
  let totalReceivedMessages = 0;
  let totalMissingMessages = 0;
  let totalDuplicates = 0;
  let totalOrderingErrors = 0;

  for (const st of clientStates.values()) {
    totalDuplicates += st.duplicates;
    totalOrderingErrors += st.liveOrderingErrors.length;
  }

  let prevCreatedAtMs = null;
  for (const seq of ballSeqs) {
    const b = perBall.get(seq);
    const uniqueClients = new Map();
    for (const rec of b.receives) {
      if (!uniqueClients.has(rec.idx)) {
        uniqueClients.set(rec.idx, rec.recvMs);
      }
    }

    const times = Array.from(uniqueClients.values());
    const minT = times.length ? Math.min(...times) : null;
    const maxT = times.length ? Math.max(...times) : null;
    const spreadMs = minT !== null && maxT !== null ? maxT - minT : null;
    if (spreadMs !== null) spreadValues.push(spreadMs);

    if (b.publishedAtMs !== null) {
      for (const recvMs of times) {
        rawLatencyValues.push(recvMs - b.publishedAtMs);
        adjustedLatencyValues.push(recvMs - b.publishedAtMs + clockOffsetMs);
      }
    }

    if (b.createdAtMs !== null && prevCreatedAtMs !== null) {
      ballIntervalsMs.push(b.createdAtMs - prevCreatedAtMs);
    }
    prevCreatedAtMs = b.createdAtMs;

    const receivedCount = uniqueClients.size;
    const missingCount = Math.max(0, b.expectedClients - receivedCount);
    const dupesForBall = b.receives.length - receivedCount;

    totalExpectedMessages += b.expectedClients;
    totalReceivedMessages += receivedCount;
    totalMissingMessages += missingCount;

    perBallSummary.push({
      seq,
      received: receivedCount,
      expected: b.expectedClients,
      missing: missingCount,
      duplicates: dupesForBall,
      firstRecvIso: minT ? new Date(minT).toISOString() : null,
      lastRecvIso: maxT ? new Date(maxT).toISOString() : null,
      spreadMs,
    });
  }

  const deliverySuccessPct = totalExpectedMessages
    ? Number(((totalReceivedMessages / totalExpectedMessages) * 100).toFixed(2))
    : 0;

  const spreadSummary = summarizeNumbers(spreadValues);
  const adjustedLatencySummary = summarizeNumbers(adjustedLatencyValues);
  const intervalSummary = summarizeNumbers(ballIntervalsMs);

  const report = {
    testedAt: new Date().toISOString(),
    targetUrl: httpBase,
    clientsRequested: opts.clients,
    clientsConnected: connMetrics.length,
    failedConnects,
    unexpectedDisconnects: unexpectedDisconnects.length,
    durationSeconds: opts.duration,
    abortedReason,
    startSeq: measurementStartSeq,
    ballsObserved: ballSeqs.length,
    expectedMessages: totalExpectedMessages,
    receivedMessages: totalReceivedMessages,
    missingMessages: totalMissingMessages,
    duplicateMessages: totalDuplicates,
    orderingErrors: totalOrderingErrors,
    deliverySuccessPct,
    connectTimeMs: summarizeNumbers(connMetrics.map((m) => m.connectMs)),
    wsRttMs: rttSummary,
    estimatedClockOffsetMs: offsets.length ? clockOffsetMs : null,
    offsetUncertaintyPlusMinusMs: offsetUncertaintyMs,
    rawClientMinusServerPublishMs: summarizeNumbers(rawLatencyValues),
    offsetAdjustedLatencyMs: adjustedLatencySummary,
    fanOutSpreadMs: spreadSummary,
    ballIntervalMs: intervalSummary,
    auxiliaryEvents: auxiliaryCounts,
    reconnectTest: reconnectResults,
    aiCheck: aiCheckResult,
    perBall: perBallSummary,
    errors: errors.slice(0, 10),
  };

  console.log('\n--- Per-Ball Delivery Summary ---');
  for (const row of perBallSummary) {
    console.log(
      `seq ${row.seq}: ${row.received}/${row.expected} clients, missing=${row.missing}, dupes=${row.duplicates}, spread=${row.spreadMs} ms`
    );
  }

  console.log('\n--- Load Test Summary ---');
  console.log(
    JSON.stringify(
      {
        clientsConnected: `${report.clientsConnected}/${report.clientsRequested}`,
        ballsObserved: report.ballsObserved,
        expectedMessages: report.expectedMessages,
        receivedMessages: report.receivedMessages,
        deliverySuccessPct: `${report.deliverySuccessPct}%`,
        missingMessages: report.missingMessages,
        duplicateMessages: report.duplicateMessages,
        orderingErrors: report.orderingErrors,
        unexpectedDisconnects: report.unexpectedDisconnects,
        fanOutSpreadMs: report.fanOutSpreadMs,
        offsetAdjustedLatencyMs: report.offsetAdjustedLatencyMs,
        estimatedClockOffsetMs: report.estimatedClockOffsetMs,
        offsetUncertaintyPlusMinusMs: report.offsetUncertaintyPlusMinusMs,
        ballIntervalMs: report.ballIntervalMs,
        reconnectTest: report.reconnectTest,
        aiCheck: report.aiCheck,
      },
      null,
      2
    )
  );

  if (opts.jsonOut) {
    const outPath = path.resolve(opts.jsonOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`Saved JSON report to ${outPath}`);
  }

  const passed =
    !abortedReason &&
    failedConnects === 0 &&
    unexpectedDisconnects.length === 0 &&
    ballSeqs.length > 0 &&
    totalMissingMessages === 0 &&
    totalDuplicates === 0 &&
    totalOrderingErrors === 0 &&
    (spreadSummary.max === null || spreadSummary.max <= 1000) &&
    reconnectResults.every((r) => r.orderedNoGaps);

  if (!passed) {
    console.error('\nFAIL: One or more load test assertions failed.');
    process.exit(1);
  }
  console.log('\nPASS: All 50-client fan-out and reconnect checks succeeded.');
}

main().catch((err) => {
  console.error('LOAD TEST ERROR:', err.message);
  process.exit(1);
});
