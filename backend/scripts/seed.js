require('dotenv').config();
const bcrypt = require('bcryptjs');
const pool = require('../src/db');

async function seed() {
  try {
    const isProduction = process.env.NODE_ENV === 'production';
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@krikbuzz.test').trim().toLowerCase();
    const configuredAdminPassword = (process.env.SEED_ADMIN_PASSWORD || '').trim();
    const adminPassword =
      configuredAdminPassword || (!isProduction ? 'Admin@123' : '');

    if (adminPassword) {
      const adminHash = await bcrypt.hash(adminPassword, 10);
      await pool.query(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO NOTHING`,
        [adminEmail, adminHash, 'Admin User', 'admin']
      );
    } else {
      console.warn(
        'Skipping default admin user in production: set SEED_ADMIN_PASSWORD to seed an admin account.'
      );
    }

    // Keep public demo fan login for convenient evaluation.
    const fanHash = await bcrypt.hash('Fan@123', 10);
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

    console.log('Seed complete: demo match and configured users ready.');
  } catch (err) {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

void seed();
