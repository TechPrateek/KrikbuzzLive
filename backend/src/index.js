require('dotenv').config();
const http = require('http');
const app = require('./app');
const { startSimulator } = require('./services/simulator');
const { attachWebSocketHub } = require('./ws/hub');

const PORT = process.env.PORT || 4000;

const server = http.createServer(app);
attachWebSocketHub(server);

server.listen(PORT, () => {
  console.log(`Krikbuzz Live backend listening on port ${PORT}`);
  startSimulator('demo');
});
