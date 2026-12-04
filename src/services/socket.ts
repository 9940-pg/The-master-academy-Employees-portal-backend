import { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import { ACCESS_COOKIE, verifyAccessToken, verifySocketToken } from '../utils/jwt.js';

let io: Server | null = null;

function parseCookies(cookieHeader?: string): Record<string, string> {
  if (!cookieHeader) return {};
  return cookieHeader.split(';').reduce<Record<string, string>>((acc, part) => {
    const idx = part.indexOf('=');
    if (idx > -1) {
      const k = decodeURIComponent(part.slice(0, idx).trim());
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      acc[k] = v;
    }
    return acc;
  }, {});
}

export function getAllowedOrigins(): string[] {
  const raw = process.env.FRONTEND_URL || 'http://localhost:5173';
  const configured = raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  if (process.env.NODE_ENV !== 'production') {
    for (const devOrigin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:5174']) {
      if (!configured.includes(devOrigin)) {
        configured.push(devOrigin);
      }
    }
  }
  return configured;
}

export function isOriginAllowed(origin: string | undefined, allowedOrigins: string[]): boolean {
  if (!origin) return true;
  const clean = origin.replace(/\/+$/, '');
  if (allowedOrigins.includes(clean)) return true;
  if (
    process.env.NODE_ENV !== 'production' &&
    /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(clean)
  ) {
    return true;
  }
  return false;
}

export function initSocket(httpServer: HttpServer) {
  const allowedOrigins = getAllowedOrigins();
  io = new Server(httpServer, {
    cors: {
      origin: (origin, cb) => {
        if (isOriginAllowed(origin, allowedOrigins)) return cb(null, true);
        return cb(new Error('Origin not allowed by CORS'));
      },
      credentials: true,
    },
  });

  io.use((socket, next) => {
    try {
      const authToken =
        typeof socket.handshake.auth?.socketToken === 'string'
          ? socket.handshake.auth.socketToken
          : null;
      if (authToken) {
        const payload = verifySocketToken(authToken);
        socket.data.userId = payload.sub;
        socket.data.role = payload.role;
        return next();
      }
      const cookies = parseCookies(socket.handshake.headers.cookie);
      const cookieToken = cookies[ACCESS_COOKIE];
      if (!cookieToken) {
        return next(new Error('Unauthorized'));
      }
      const payload = verifyAccessToken(cookieToken);
      socket.data.userId = payload.sub;
      socket.data.role = payload.role;
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;
    const role = socket.data.role as string;
    if (userId) {
      socket.join(`user:${userId}`);
    }
    if (role === 'ADMIN') {
      socket.join('admins');
    }
  });

  return io;
}

export function getIo(): Server | null {
  return io;
}

export function emitToUser(userId: string, event: string, payload: unknown) {
  if (io) {
    io.to(`user:${userId}`).emit(event, payload);
  }
}
