import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Plugin } from '@workspace/runtime';
import { AUTH_PATH } from '@workspace/protocol/host';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { parse } from 'hono/utils/cookie';
import { applyMigrations } from '../sqlite/services.js';
import {
  type AccessCodeVerifier,
  issueAccessCode,
  readAccessCodeVerifier,
  verifyAccessCode,
} from './access-code.js';
import { acceptsSiteRequest } from './services.js';

export { issueAccessCode, readAccessCodeVerifier };
export { createDesktopAuth, desktopSessionCookie } from './desktop.js';

const COOKIE = 'beluga_session';
const sessionLifetimeSeconds = 24 * 60 * 60;
const loginWindowMs = 60_000;
const maxLoginAttempts = 10;
const authSessionsTableSql =
  'CREATE TABLE IF NOT EXISTS auth_sessions (token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, revision TEXT NOT NULL) STRICT';

function parseAuthOrigin(value: string) {
  const origin = new URL(value);
  const secure = origin.protocol === 'https:';
  if (value !== origin.origin || (!secure && origin.protocol !== 'http:')) {
    throw new Error('Use an HTTP or HTTPS origin for Beluga, without a path.');
  }
  return { origin, secure };
}

function hashSessionToken(origin: string, id: string) {
  return createHash('sha256').update(origin).update('\0').update(id).digest('hex');
}

export async function issueAccessCodeSession(options: {
  origin: string;
  databasePath: string;
  verifierPath: string;
}) {
  const { origin } = parseAuthOrigin(options.origin);
  const verifier = await readAccessCodeVerifier(options.verifierPath);
  const db = new DatabaseSync(options.databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    applyMigrations(db, [(database) => database.exec(authSessionsTableSql)]);
    const issuedAt = Date.now();
    db.prepare('DELETE FROM auth_sessions WHERE expires <= ? OR revision <> ?').run(
      issuedAt,
      verifier.digest,
    );
    const token = crypto.randomUUID();
    db.prepare('INSERT INTO auth_sessions (token_hash, expires, revision) VALUES (?, ?, ?)').run(
      hashSessionToken(origin.origin, token),
      issuedAt + sessionLifetimeSeconds * 1000,
      verifier.digest,
    );
    return { token, maxAge: sessionLifetimeSeconds };
  } finally {
    db.close();
  }
}

export interface AccessCodeOptions {
  origin: string;
  databasePath: string;
  loadVerifier(): Promise<AccessCodeVerifier>;
}

export function createAccessCodeAuth(options: AccessCodeOptions): Plugin {
  const { origin, secure } = parseAuthOrigin(options.origin);

  return {
    id: 'auth-access-code',
    provides: ['auth'],
    setup(context) {
      const db = new DatabaseSync(options.databasePath);
      context.onDispose(() => db.close());
      db.exec('PRAGMA busy_timeout = 5000');
      applyMigrations(db, [(database) => database.exec(authSessionsTableSql)]);
      const activeSession = db.prepare(
        'SELECT 1 FROM auth_sessions WHERE token_hash = ? AND revision = ? AND expires > ?',
      );
      const renewSession = db.prepare(
        'UPDATE auth_sessions SET expires = ? WHERE token_hash = ? AND revision = ? AND expires > ?',
      );
      const createSession = db.prepare(
        'INSERT INTO auth_sessions (token_hash, expires, revision) VALUES (?, ?, ?)',
      );
      const revokeSession = db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?');
      const pruneSessions = db.prepare(
        'DELETE FROM auth_sessions WHERE expires <= ? OR revision <> ?',
      );

      const tokenHash = (id: string) => hashSessionToken(origin.origin, id);

      let loginAttempts = 0;
      let loginWindowEndsAt = 0;

      const credential = () => options.loadVerifier().catch(() => undefined);

      const cookie = {
        httpOnly: true,
        secure,
        sameSite: 'Strict',
        path: '/',
      } as const;

      const cookieId = (request: Request) =>
        parse(request.headers.get('cookie') ?? '', COOKIE)[COOKIE];

      const fromSite = (request: Request) => request.headers.get('origin') === origin.origin;

      const sessionIdentity = async (request: Request) => {
        if (!acceptsSiteRequest(request, origin.origin)) {
          return undefined;
        }
        const id = cookieId(request);
        const verifier = id ? await credential() : undefined;
        return id && verifier ? { id, hash: tokenHash(id), revision: verifier.digest } : undefined;
      };

      const authenticate = async (request: Request) => {
        const session = await sessionIdentity(request);
        return Boolean(session && activeSession.get(session.hash, session.revision, Date.now()));
      };

      const app = new Hono().basePath(AUTH_PATH);
      app.use('*', async (c, next) => {
        c.header('Cache-Control', 'no-store');
        await next();
      });

      app.get('/session', async (c) => c.json({ authenticated: await authenticate(c.req.raw) }));

      app.post('/visit', async (c) => {
        const session = await sessionIdentity(c.req.raw);
        const now = Date.now();
        if (
          !session ||
          !renewSession.run(
            now + sessionLifetimeSeconds * 1000,
            session.hash,
            session.revision,
            now,
          ).changes
        ) {
          return c.json({ error: 'Unauthorized' }, 401);
        }
        setCookie(c, COOKIE, session.id, { ...cookie, maxAge: sessionLifetimeSeconds });
        return c.body(null, 204);
      });

      app.post('/login', bodyLimit({ maxSize: 2048 }), async (c) => {
        if (!fromSite(c.req.raw)) {
          return c.json({ error: 'Forbidden' }, 403);
        }

        const verifier = await credential();
        if (!verifier) {
          return c.json({ error: 'Beluga access is unavailable.' }, 503);
        }

        const now = Date.now();
        if (now >= loginWindowEndsAt) {
          loginAttempts = 0;
          loginWindowEndsAt = now + loginWindowMs;
        }
        if (loginAttempts >= maxLoginAttempts) {
          return c.json({ error: 'Try again in a minute.' }, 429);
        }

        loginAttempts++;
        const body: unknown = await c.req.json().catch(() => null);
        const code = body && typeof body === 'object' && 'code' in body ? body.code : null;
        if (
          typeof code !== 'string' ||
          !(await verifyAccessCode(code, verifier)) ||
          (await credential())?.digest !== verifier.digest
        ) {
          return c.json({ error: 'The access code is incorrect.' }, 401);
        }

        loginAttempts = 0;
        const issuedAt = Date.now();
        pruneSessions.run(issuedAt, verifier.digest);
        const id = crypto.randomUUID();
        createSession.run(tokenHash(id), issuedAt + sessionLifetimeSeconds * 1000, verifier.digest);

        const previous = getCookie(c, COOKIE);
        if (previous) {
          revokeSession.run(tokenHash(previous));
        }
        setCookie(c, COOKIE, id, { ...cookie, maxAge: sessionLifetimeSeconds });
        return c.body(null, 204);
      });

      app.post('/logout', (c) => {
        if (!fromSite(c.req.raw)) {
          return c.json({ error: 'Forbidden' }, 403);
        }
        const id = getCookie(c, COOKIE);
        if (id) {
          revokeSession.run(tokenHash(id));
        }
        deleteCookie(c, COOKIE, cookie);
        return c.body(null, 204);
      });

      context.provide('auth', { authenticate, http: { fetch: app.fetch } });
    },
  };
}
