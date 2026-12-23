const express = require('express');
const cors = require('cors');
const healthRoutes = require('./routes/health');
const authRoutes = require('./routes/auth');
const matchRoutes = require('./routes/matches');
const { requireAuth, requireRole } = require('./middleware/auth');
require('./services/commentary');

const app = express();

app.use(cors());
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
