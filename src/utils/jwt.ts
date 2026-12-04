import jwt, { SignOptions } from 'jsonwebtoken';
import { CookieOptions, Response } from 'express';
import { Role } from '@prisma/client';

export interface JwtPayload {
  sub: string;
  email: string;
  role: Role;
  tokenVersion: number;
  purpose?: 'access' | 'refresh' | 'socket';
}

const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || 'dev-access-secret';
const REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET || 'dev-refresh-secret';
const ACCESS_EXPIRES = (process.env.JWT_ACCESS_EXPIRES_IN || '15m') as SignOptions['expiresIn'];
const REFRESH_EXPIRES = (process.env.JWT_REFRESH_EXPIRES_IN || '7d') as SignOptions['expiresIn'];

export const ACCESS_COOKIE = 'tma_access_token';
export const REFRESH_COOKIE = 'tma_refresh_token';

function cookieFlags(): Pick<CookieOptions, 'httpOnly' | 'secure' | 'sameSite' | 'domain'> {
  const isProd = process.env.NODE_ENV === 'production';
  const secure =
    process.env.COOKIE_SECURE !== undefined ? process.env.COOKIE_SECURE === 'true' : isProd;
  const sameSiteRaw = (process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
  const sameSite: CookieOptions['sameSite'] =
    sameSiteRaw === 'none' ? 'none' : sameSiteRaw === 'strict' ? 'strict' : 'lax';
  const domain = process.env.COOKIE_DOMAIN?.trim() || undefined;
  return { httpOnly: true, secure, sameSite, ...(domain ? { domain } : {}) };
}

export function signAccessToken(payload: JwtPayload): string {
  return jwt.sign({ ...payload, purpose: 'access' }, ACCESS_SECRET, { expiresIn: ACCESS_EXPIRES });
}

export function signRefreshToken(payload: JwtPayload): string {
  return jwt.sign({ ...payload, purpose: 'refresh' }, REFRESH_SECRET, { expiresIn: REFRESH_EXPIRES });
}

export function signSocketToken(payload: JwtPayload): string {
  return jwt.sign({ ...payload, purpose: 'socket' }, ACCESS_SECRET, { expiresIn: '2m' });
}

export function verifyAccessToken(token: string): JwtPayload {
  return jwt.verify(token, ACCESS_SECRET) as JwtPayload;
}

export function verifySocketToken(token: string): JwtPayload {
  const decoded = jwt.verify(token, ACCESS_SECRET) as JwtPayload;
  if (decoded.purpose && decoded.purpose !== 'socket' && decoded.purpose !== 'access') {
    throw new Error('Invalid socket token');
  }
  return decoded;
}

export function verifyRefreshToken(token: string): JwtPayload {
  return jwt.verify(token, REFRESH_SECRET) as JwtPayload;
}

export function setAuthCookies(res: Response, payload: JwtPayload) {
  const flags = cookieFlags();
  const accessToken = signAccessToken(payload);
  const refreshToken = signRefreshToken(payload);

  res.cookie(ACCESS_COOKIE, accessToken, {
    ...flags,
    maxAge: 15 * 60 * 1000,
    path: '/',
  });

  res.cookie(REFRESH_COOKIE, refreshToken, {
    ...flags,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/api/auth',
  });
}

export function clearAuthCookies(res: Response) {
  const flags = cookieFlags();
  res.clearCookie(ACCESS_COOKIE, { ...flags, path: '/' });
  res.clearCookie(REFRESH_COOKIE, { ...flags, path: '/api/auth' });
}
