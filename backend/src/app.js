const express = require('express');
const cors = require('cors');
const healthRoutes = require('./routes/health');
const authRoutes = require('./routes/auth');
const matchRoutes = require('./routes/matches');
const { requireAuth, requireRole } = require('./middleware/auth');
require('./services/commentary');

const app = express();

app.disable('x-powered-by');

const DEFAULT_ALLOWED_ORIGINS = [
  'https://frontend-sandy-zeta-affiiuywfj.vercel.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

function getAllowedOrigins() {
  const extra = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
}

app.use(
  cors({
    origin(origin, callback) {
      // Allow server-to-server, curl, and test requests with no Origin header.
      if (!origin || getAllowedOrigins().has(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
  })
);
app.use(express.json());

app.use('/api/health', healthRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/matches', matchRoutes);

// Phase 1 verification routes to confirm auth and server-side role checks work.
app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

app.get('/api/admin-check', requireAuth, requireRole('admin'), (req, res) => {
  res.json({ ok: true });
});

// Fallback error handler so unexpected errors return JSON instead of HTML.
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

module.exports = app;
