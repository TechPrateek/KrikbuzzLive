const { WebSocketServer, WebSocket } = require('ws');
const pool = require('../db');
const { ballEvents, touchSimulator, setViewerCount, stopAllSimulators } = require('../services/simulator');

const HEARTBEAT_INTERVAL_MS = 30000;
const MAX_BUFFERED_BYTES = 1024 * 1024; // 1MB backpressure cap per socket
const REPLAY_BATCH_SIZE = 500;
const MAX_REPLAY_BUFFER_ITEMS = 10000;

// Map<matchId, Set<client>> keeps fan-out O(subscribers of that match).
const clientsByMatch = new Map();

function addClient(client) {
  let set = clientsByMatch.get(client.matchId);
  if (!set) {
    set = new Set();
    clientsByMatch.set(client.matchId, set);
  }
  set.add(client);

  // Keep the demo simulator alive on every WebSocket connect.
  if (client.matchId === 'demo') {
    setViewerCount('demo', set.size);
    touchSimulator('demo');
  }
}

function removeClient(client) {
  const set = clientsByMatch.get(client.matchId);
  if (!set) {
    return;
  }
  set.delete(client);
  const remaining = set.size;
  if (remaining === 0) {
    clientsByMatch.delete(client.matchId);
  }
  // Do not pause immediately when the last viewer leaves; let the 180s idle deadline expire first.
  if (client.matchId === 'demo') {
    setViewerCount('demo', remaining);
  }
}

function sendSafe(client, payload) {
  if (client.socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  // Drop slow consumers rather than letting server RAM grow unboundedly; they can reconnect with since=lastSeq.
  if (client.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    client.socket.terminate();
    removeClient(client);
    return false;
  }
  client.socket.send(payload);
  return true;
}

// Shared broadcast helper: stringify once and fan out to every OPEN client for the match.
function broadcastToMatch(matchId, messageObj) {
  const clients = clientsByMatch.get(matchId);
  if (!clients || clients.size === 0) {
    return;
  }

  const payload = JSON.stringify(messageObj);
  for (const client of clients) {
    if (client.socket.readyState !== WebSocket.OPEN) {
      continue;
    }
    sendSafe(client, payload);
  }
}

function publishLeaderboard(event) {
  broadcastToMatch(event.matchId, {
    type: 'leaderboard',
    matchId: event.matchId,
    leaderboard: event.leaderboard,
  });
}

function publishChat(message) {
  broadcastToMatch(message.match_id, {
    type: 'chat',
    ...message,
  });
}

function publishCommentary(event) {
  broadcastToMatch(event.matchId, {
    type: 'commentary',
    matchId: event.matchId,
    seq: event.seq,
    commentary: event.commentary,
  });
}

function publishInningsSummary(summary) {
  broadcastToMatch(summary.match_id, {
    type: 'innings_summary',
    matchId: summary.match_id,
    cycle: summary.cycle,
    innings: summary.innings,
    summary,
  });
}

// Single broadcast entrypoint so we can later swap ballEvents for Redis pub/sub without touching clients.
function publishBall(ball) {
  const clients = clientsByMatch.get(ball.match_id);
  if (!clients || clients.size === 0) {
    return;
  }

  // Stringify once per ball instead of once per connected client.
  const payload = JSON.stringify({
    type: 'ball',
    ...ball,
    publishedAtMs: Date.now(),
  });

  for (const client of clients) {
    if (client.socket.readyState !== WebSocket.OPEN) {
      continue;
    }

    if (client.replaying) {
      // Bound buffer memory for slow or stalled replaying clients.
      if (client.buffer.length >= MAX_REPLAY_BUFFER_ITEMS) {
        client.socket.terminate();
        removeClient(client);
        continue;
      }
      // Hold live balls until DB replay finishes so missed and live balls never arrive out of order.
      client.buffer.push({ seq: ball.seq, payload });
      continue;
    }

    if (ball.seq > client.lastSentSeq) {
      if (sendSafe(client, payload)) {
        client.lastSentSeq = ball.seq;
      }
    }
  }
}

async function replayMissedBalls(client, since) {
  if (client.closed || client.socket.readyState !== WebSocket.OPEN) {
    return;
  }

  // Step 1: Register as replaying BEFORE querying DB so any ball arriving during the query is buffered.
  addClient(client);

  const latestRes = await pool.query(
    'SELECT COALESCE(MAX(seq), 0)::int AS last_seq FROM balls WHERE match_id = $1',
    [client.matchId]
  );
  if (client.closed || client.socket.readyState !== WebSocket.OPEN) {
    return;
  }

  const helloPayload = JSON.stringify({
    type: 'hello',
    matchId: client.matchId,
    lastSeq: latestRes.rows[0].last_seq,
    serverTimeMs: Date.now(),
  });
  sendSafe(client, helloPayload);

  // Step 2: Load every missed ball strictly after `since` in paginated batches of 500.
  let cursorSeq = since;
  while (true) {
    if (client.closed || client.socket.readyState !== WebSocket.OPEN) {
      return;
    }

    const missedRes = await pool.query(
      `SELECT seq, match_id, cycle, innings, "over", ball_in_over,
              batter, bowler, runs, extra_type, extra_runs,
              is_wicket, is_legal, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [client.matchId, cursorSeq, REPLAY_BATCH_SIZE]
    );

    if (client.closed || client.socket.readyState !== WebSocket.OPEN) {
      return;
    }

    const batch = missedRes.rows;
    for (const row of batch) {
      if (row.seq > client.lastSentSeq) {
        const sent = sendSafe(client, JSON.stringify({ type: 'ball', ...row }));
        if (!sent) {
          return;
        }
        client.lastSentSeq = row.seq;
      }
      cursorSeq = row.seq;
    }

    if (batch.length < REPLAY_BATCH_SIZE) {
      break;
    }

    // Yield briefly between 500-ball batches so socket writes flush and close/backpressure events run.
    await new Promise((resolve) => setImmediate(resolve));
  }

  if (client.closed || client.socket.readyState !== WebSocket.OPEN) {
    return;
  }

  // Step 3: Flush buffered live balls in ascending order, skipping any covered by DB replay.
  client.buffer.sort((a, b) => a.seq - b.seq);
  while (client.buffer.length > 0) {
    const item = client.buffer.shift();
    if (item.seq > client.lastSentSeq) {
      const sent = sendSafe(client, item.payload);
      if (!sent) {
        return;
      }
      client.lastSentSeq = item.seq;
    }
  }

  // Step 4: Switch to live mode; no async gap between flush and flip prevents missed events.
  client.replaying = false;
}

function attachWebSocketHub(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  const onBall = (ball) => {
    publishBall(ball);
  };
  const onLeaderboard = (event) => {
    publishLeaderboard(event);
  };
  const onChat = (message) => {
    publishChat(message);
  };
  const onCommentary = (event) => {
    publishCommentary(event);
  };
  const onInningsSummary = (summary) => {
    publishInningsSummary(summary);
  };
  ballEvents.on('ball', onBall);
  ballEvents.on('leaderboard', onLeaderboard);
  ballEvents.on('chat', onChat);
  ballEvents.on('commentary', onCommentary);
  ballEvents.on('innings_summary', onInningsSummary);

  wss.on('connection', async (socket, req) => {
    const url = new URL(req.url, 'http://localhost');
    const matchId = (url.searchParams.get('matchId') || '').trim();
    const rawSince = url.searchParams.get('since');

    if (!matchId) {
      socket.close(1008, 'unknown match');
      return;
    }

    let since = 0;
    if (rawSince !== null) {
      if (!/^\d+$/.test(rawSince.trim())) {
        socket.close(1008, 'bad since');
        return;
      }
      since = Number(rawSince.trim());
    }

    const client = {
      matchId,
      socket,
      replaying: true,
      buffer: [],
      lastSentSeq: since,
      isAlive: true,
      closed: false,
    };

    const cleanup = () => {
      client.closed = true;
      client.buffer = [];
      removeClient(client);
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('pong', () => {
      client.isAlive = true;
    });

    try {
      const matchRes = await pool.query('SELECT id FROM matches WHERE id = $1', [matchId]);
      if (client.closed || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      if (matchRes.rows.length === 0) {
        socket.close(1008, 'unknown match');
        return;
      }

      await replayMissedBalls(client, since);
    } catch (err) {
      console.error('WebSocket connection error:', err.message);
      cleanup();
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(1011, 'internal error');
      }
    }
  });

  // Ping clients every 30s and drop dead connections that missed the previous ping.
  const heartbeatTimer = setInterval(() => {
    for (const clients of clientsByMatch.values()) {
      for (const client of clients) {
        if (!client.isAlive) {
          client.socket.terminate();
          removeClient(client);
          continue;
        }
        client.isAlive = false;
        if (client.socket.readyState === WebSocket.OPEN) {
          client.socket.ping();
        }
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  const shutdown = () => {
    clearInterval(heartbeatTimer);
    ballEvents.off('ball', onBall);
    ballEvents.off('leaderboard', onLeaderboard);
    ballEvents.off('chat', onChat);
    ballEvents.off('commentary', onCommentary);
    ballEvents.off('innings_summary', onInningsSummary);
    clientsByMatch.clear();
    stopAllSimulators();
  };

  wss.on('close', shutdown);
  httpServer.on('close', () => {
    shutdown();
    wss.close();
  });

  return wss;
}

module.exports = {
  attachWebSocketHub,
  publishBall,
  publishLeaderboard,
  publishChat,
  publishCommentary,
  publishInningsSummary,
};
