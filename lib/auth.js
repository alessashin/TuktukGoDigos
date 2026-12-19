import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const COOKIE_NAME = 'tuktukgo_session';
const SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 days

function loadOrCreateSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET;
  }
  const dataDir = path.resolve(process.cwd(), 'data');
  const secretPath = path.join(dataDir, '.session_secret');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(secretPath)) {
      const existing = fs.readFileSync(secretPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    const fresh = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(secretPath, fresh, { mode: 0o600 });
    return fresh;
  } catch {
    return crypto.randomBytes(48).toString('hex');
  }
}

const SESSION_SECRET = loadOrCreateSecret();

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
  }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexKey] = parts;
  const derivedBuf = crypto.scryptSync(String(password), salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
  });
  const storedBuf = Buffer.from(hexKey, 'hex');
  if (derivedBuf.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, storedBuf);
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

export function signSessionToken(payload) {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    uid: payload.uid,
    role: payload.role,
    iat: now,
    exp: now + SESSION_TTL_SEC,
  };
  const encoded = base64UrlEncode(JSON.stringify(body));
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest()
  );
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx === -1) return null;
  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!encoded || !sig) return null;

  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest()
  );
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(encoded));
    const now = Math.floor(Date.now() / 1000);
    if (!parsed || typeof parsed.uid !== 'number' || !parsed.exp || parsed.exp < now) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookies(req) {
  const header = req.headers?.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

export function setSessionCookie(res, payload) {
  const token = signSessionToken(payload);
  const isProd = process.env.NODE_ENV === 'production';
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (isProd && process.env.FORCE_SECURE_COOKIE !== 'false') {
    attrs.push('Secure');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export function clearSessionCookie(res) {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
  );
}

export function generateShareToken() {
  return crypto.randomBytes(12).toString('base64url');
}

export function createAuthMiddleware(db) {
  return async function attachUser(req, _res, next) {
    try {
      const cookies = parseCookies(req);
      const token = cookies[COOKIE_NAME];
      const session = verifySessionToken(token);
      if (!session) {
        req.user = null;
        return next();
      }
      const user = await db.queryOne(
        `SELECT id, full_name, phone, email, role, discount_type, discount_id_ref,
                discount_verification_status, emergency_contact_name, emergency_contact_phone,
                phone_verified, is_verified, created_at
         FROM users WHERE id = $1`,
        [session.uid]
      );
      if (!user) {
        req.user = null;
        return next();
      }
      user.is_verified = Boolean(user.is_verified);
      user.phone_verified = Boolean(user.phone_verified);
      if (user.role === 'driver' || user.role === 'superadmin') {
        const driver = await db.queryOne(
          `SELECT id, user_id, toda_name, body_number, plate_number, mtop_number,
                  gcash_name, gcash_number, verification_status, is_online,
                  current_lat, current_lng, last_ping_at
           FROM drivers WHERE user_id = $1`,
          [user.id]
        );
        if (driver) {
          driver.is_online = Boolean(driver.is_online);
        }
        user.driver = driver || null;
      }
      req.user = user;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireAuth(allowedRoles = null) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required. Please sign in.' });
    }
    if (Array.isArray(allowedRoles) && allowedRoles.length > 0) {
      const permitted =
        allowedRoles.includes(req.user.role) || req.user.role === 'superadmin';
      if (!permitted) {
        return res.status(403).json({
          error: `Access denied. Required role: ${allowedRoles.join(' or ')}.`,
        });
      }
    }
    next();
  };
}
