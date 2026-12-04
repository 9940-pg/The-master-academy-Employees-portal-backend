import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

function buildDatasourceUrl(): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (!parsed.searchParams.has('connection_limit')) {
      parsed.searchParams.set('connection_limit', process.env.PRISMA_CONNECTION_LIMIT || '10');
    }
    if (!parsed.searchParams.has('pool_timeout')) {
      parsed.searchParams.set('pool_timeout', '15');
    }
    const needsSsl =
      process.env.DB_SSL === 'true' || parsed.hostname.endsWith('.render.com');
    if (needsSsl && !parsed.searchParams.has('sslmode')) {
      parsed.searchParams.set('sslmode', 'require');
    }
    return parsed.toString();
  } catch {
    return raw;
  }
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient; pgPool?: Pool };
const datasourceUrl = buildDatasourceUrl();

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    ...(datasourceUrl ? { datasources: { db: { url: datasourceUrl } } } : {}),
    log: process.env.NODE_ENV === 'development' ? ['error'] : ['error'],
  });

function createPgPool(): Pool {
  const raw = process.env.DATABASE_URL;
  let ssl: false | { rejectUnauthorized: boolean } = false;
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (
        process.env.DB_SSL === 'true' ||
        parsed.hostname.endsWith('.render.com') ||
        parsed.searchParams.get('sslmode') === 'require'
      ) {
        ssl = { rejectUnauthorized: false };
      }
    } catch {
      // Ignore malformed URL
    }
  }
  return new Pool({
    connectionString: raw,
    max: Number(process.env.PRISMA_CONNECTION_LIMIT || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    ...(ssl ? { ssl } : {}),
  });
}

export const pgPool: Pool = globalForPrisma.pgPool ?? createPgPool();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
  globalForPrisma.pgPool = pgPool;
}

export async function verifyPostgresConnection() {
  await Promise.all([prisma.$queryRaw`SELECT 1`, pgPool.query('SELECT 1')]);
}

export async function closeDbConnections() {
  await Promise.allSettled([prisma.$disconnect(), pgPool.end()]);
}

export async function withDbRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err: any) {
      attempt += 1;
      const code = err?.code;
      const retryable = code === 'P1001' || code === 'P1017' || code === 'P2024' || code === 'P2034';
      if (!retryable || attempt > retries) throw err;
      await new Promise((r) => setTimeout(r, 150 * attempt));
    }
  }
}
