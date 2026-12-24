require('dotenv').config();
const http = require('http');
const app = require('./app');
const { attachWebSocketHub } = require('./ws/hub');
const { scorePendingOvers } = require('./services/predictions');
const { recoverMissingInningsSummaries } = require('./services/inningsSummary');
const { logVapidStartupStatus } = require('./services/pushNotifications');
const { getSimulatorMode, startSimulator } = require('./services/simulator');
require('./services/commentary');

const PORT = process.env.PORT || 4000;

const server = http.createServer(app);
attachWebSocketHub(server);

server.listen(PORT, () => {
  console.log(`Krikbuzz Live backend listening on port ${PORT}`);
  logVapidStartupStatus();
  // Always-live mode starts the demo simulator immediately on startup (default for evaluation).
  if (getSimulatorMode() === 'always-live') {
    startSimulator('demo');
  }
  // Recover any completed-but-unscored predictions left behind before a server restart.
  scorePendingOvers('demo').catch((err) => {
    console.error('Startup prediction recovery error:', err.message);
  });
  // Recover at most the latest 2 completed innings missing a summary without bursting AI quota.
  recoverMissingInningsSummaries('demo', { maxRecover: 2 }).catch((err) => {
    console.error('Startup innings summary recovery error:', err.message);
  });
});
