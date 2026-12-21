require('dotenv').config();
const bcrypt = require('bcryptjs');
const pool = require('../src/db');

async function seed() {
  try {
    const adminHash = await bcrypt.hash('Admin@123', 10);
    const fanHash = await bcrypt.hash('Fan@123', 10);

    // Use ON CONFLICT DO NOTHING so re-running seed is safe during local dev.
    await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING`,
      ['admin@krikbuzz.test', adminHash, 'Admin User', 'admin']
    );

    await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING`,
      ['fan@krikbuzz.test', fanHash, 'Fan User', 'fan']
    );

    await pool.query(
      `INSERT INTO matches (id, team_a, team_b, status)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      ['demo', 'India', 'Australia', 'live']
    );

    console.log('Seed complete: admin user, fan user, and demo match ready.');
  } catch (err) {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

seed();
