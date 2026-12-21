require('dotenv').config();
const { Pool } = require('pg');

// Managed Postgres providers (Neon, Supabase, Render) require SSL, and often
// use pooler/self-signed certs that fail strict CA verification by default.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

module.exports = pool;
