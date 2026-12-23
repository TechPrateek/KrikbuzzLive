require('dotenv').config();
const http = require('http');
const app = require('./app');
const { attachWebSocketHub } = require('./ws/hub');
const { scorePendingOvers } = require('./services/predictions');
require('./services/commentary');

const PORT = process.env.PORT || 4000;

const server = http.createServer(app);
attachWebSocketHub(server);

// Simulator starts when touched by WS connect or match REST calls (ws/hub.js, routes/matches.js).
server.listen(PORT, () => {
  console.log(`Krikbuzz Live backend listening on port ${PORT}`);
  // Recover any completed-but-unscored predictions left behind before a server restart.
  scorePendingOvers('demo').catch((err) => {
    console.error('Startup prediction recovery error:', err.message);
  });
});
