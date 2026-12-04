import 'dotenv/config';
import mysql from 'mysql2/promise';

async function ensureDatabase() {
  const urlStr = process.env.DATABASE_URL;
  if (!urlStr) {
    throw new Error('DATABASE_URL is not configured in backend/.env');
  }
  const url = new URL(urlStr);
  const dbName = url.pathname.replace(/^\//, '');
  if (!dbName) {
    throw new Error('DATABASE_URL must specify a database name (e.g. /master_academy)');
  }

  const conn = await mysql.createConnection({
    host: url.hostname || '127.0.0.1',
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username || 'root'),
    password: decodeURIComponent(url.password || ''),
  });

  await conn.query(
    `CREATE DATABASE IF NOT EXISTS \`${dbName.replace(/`/g, '')}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
  );
  await conn.end();
  console.log(`Database "${dbName}" is ready (utf8mb4_unicode_ci).`);
}

ensureDatabase().catch((err) => {
  console.error('Failed to ensure MySQL database:', err);
  process.exit(1);
});

