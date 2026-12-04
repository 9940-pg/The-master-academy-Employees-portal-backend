import 'dotenv/config';
import { Client } from 'pg';

async function ensureDatabase() {
  const urlStr = process.env.DATABASE_URL;
  if (!urlStr) {
    throw new Error('DATABASE_URL is not configured in backend/.env');
  }
  const url = new URL(urlStr);
  const dbName = url.pathname.replace(/^\//, '');
  if (!dbName) {
    throw new Error('DATABASE_URL must specify a database name (e.g. /master_academy_portal)');
  }

  const useSsl =
    process.env.DB_SSL === 'true' ||
    url.hostname.endsWith('.render.com') ||
    url.searchParams.get('sslmode') === 'require';

  const client = new Client({
    host: url.hostname || '127.0.0.1',
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username || 'postgres'),
    password: decodeURIComponent(url.password || ''),
    database: 'postgres',
    ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });

  await client.connect();
  try {
    const existsRes = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (existsRes.rowCount === 0) {
      const safeName = dbName.replace(/"/g, '""');
      await client.query(`CREATE DATABASE "${safeName}" ENCODING 'UTF8'`);
    }
    console.log(`PostgreSQL database "${dbName}" is ready (UTF8).`);
  } finally {
    await client.end();
  }
}

ensureDatabase().catch((err) => {
  console.error('Failed to ensure PostgreSQL database:', err);
  process.exit(1);
});
