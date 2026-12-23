require('dotenv').config();
const http = require('http');
const app = require('./app');
const { attachWebSocketHub } = require('./ws/hub');

const PORT = process.env.PORT || 4000;

const server = http.createServer(app);
attachWebSocketHub(server);

// Simulator starts automatically when the first WebSocket viewer connects in ws/hub.js.
server.listen(PORT, () => {
  console.log(`Krikbuzz Live backend listening on port ${PORT}`);
});
