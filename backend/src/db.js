require('dotenv').config();
const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL || '';
const isLocalDb =
  connectionString.includes('localhost') ||
  connectionString.includes('127.0.0.1') ||
  connectionString.includes('sslmode=disable');

// Managed Postgres providers (Neon, Supabase, Render) require SSL with self-signed/pooler certs,
// while local Postgres test instances typically run without SSL.
const pool = new Pool({
  connectionString,
  ssl: isLocalDb ? false : { rejectUnauthorized: false },
});

module.exports = pool;
