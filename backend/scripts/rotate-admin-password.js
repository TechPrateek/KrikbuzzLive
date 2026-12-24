require('dotenv').config();
const bcrypt = require('bcryptjs');
const readline = require('readline');
const pool = require('../src/db');

const MIN_PASSWORD_LENGTH = 16;

function parseAdminEmail(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--email' && argv[i + 1]) {
      return argv[i + 1].trim().toLowerCase();
    }
  }
  return (process.env.SEED_ADMIN_EMAIL || 'admin@krikbuzz.test').trim().toLowerCase();
}

function getSafeDbHost(connectionString) {
  try {
    const parsed = new URL(connectionString);
    return parsed.hostname || 'unknown-host';
  } catch {
    return 'unknown-host';
  }
}

function isStrongPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
  }
  if (password.trim() !== password) {
    return 'Password must not start or end with spaces.';
  }

  let classes = 0;
  if (/[a-z]/.test(password)) classes += 1;
  if (/[A-Z]/.test(password)) classes += 1;
  if (/[0-9]/.test(password)) classes += 1;
  if (/[^A-Za-z0-9]/.test(password)) classes += 1;

  if (classes < 3) {
    return 'Password must include at least 3 of: lowercase, uppercase, digit, symbol.';
  }
  return null;
}

function promptVisible(questionText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(questionText, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function promptHidden(questionText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Interactive terminal (TTY) required for hidden password input.'));
      return;
    }

    process.stdout.write(questionText);
    const wasRaw = Boolean(process.stdin.isRaw);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');

    let value = '';

    function cleanup() {
      process.stdin.removeListener('data', onData);
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(wasRaw);
      }
      process.stdin.pause();
    }

    function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          process.stdout.write('\n');
          cleanup();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          // Ctrl+C aborted by user cleanly.
          process.stdout.write('\n');
          cleanup();
          reject(new Error('Aborted by user.'));
          return;
        }
        if (ch === '\b' || ch === '\u007f') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }
        value += ch;
      }
    }

    process.stdin.on('data', onData);
  });
}

async function rotateAdminPassword() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL environment variable is required.');
  }

  const adminEmail = parseAdminEmail(process.argv.slice(2));
  const safeHostLabel = getSafeDbHost(process.env.DATABASE_URL) ? 'configured' : 'missing';

  console.log(`Target admin account: ${adminEmail}`);
  console.log(`Target database connection: ${safeHostLabel} (DATABASE_URL hidden for security)`);

  const confirmation = await promptVisible(
    'Confirm the selected database is production by typing PRODUCTION: '
  );
  if (confirmation !== 'PRODUCTION') {
    throw new Error('Confirmation did not match "PRODUCTION". No changes were made.');
  }

  const newPassword = await promptHidden(
    `Enter new strong admin password (min ${MIN_PASSWORD_LENGTH} chars): `
  );
  const strengthError = isStrongPassword(newPassword);
  if (strengthError) {
    throw new Error(strengthError);
  }

  const confirmPassword = await promptHidden('Confirm new admin password: ');
  if (newPassword !== confirmPassword) {
    throw new Error('Passwords do not match. No changes were made.');
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Parameterized update scoped strictly to role = 'admin' and target email.
    const res = await client.query(
      `UPDATE users
       SET password_hash = $1
       WHERE email = $2 AND role = 'admin'
       RETURNING id, email, role`,
      [passwordHash, adminEmail]
    );

    if (res.rows.length !== 1) {
      await client.query('ROLLBACK');
      throw new Error(
        `Expected exactly 1 admin account to be updated, but matched ${res.rows.length}. Rolled back.`
      );
    }

    await client.query('COMMIT');
    console.log(
      `Successfully rotated password for 1 admin account (id=${res.rows[0].id}, email=${res.rows[0].email}).`
    );
    console.log(
      'Next step: rotate JWT_SECRET in production environment settings to invalidate previously issued admin JWTs.'
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

rotateAdminPassword()
  .catch((err) => {
    console.error('Admin password rotation aborted:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });
