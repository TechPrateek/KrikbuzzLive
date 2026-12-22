require('dotenv').config();
const app = require('./app');
const { startSimulator } = require('./services/simulator');

const PORT = process.env.PORT || 4000;

app.listen(PORT, () => {
  console.log(`Krikbuzz Live backend listening on port ${PORT}`);
  startSimulator('demo');
});
