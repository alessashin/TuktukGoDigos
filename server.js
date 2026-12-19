import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDatabase, writeAuditLog } from './lib/db.js';
import {
  clearSessionCookie,
  createAuthMiddleware,
  generateShareToken,
  hashPassword,
  requireAuth,
  setSessionCookie,
  verifyPassword,
} from './lib/auth.js';
import {
  computeFareBreakdown,
  normalizeDiscountType,
  normalizeTripType,
  round2,
} from './lib/fare.js';
import {
  computeRoute,
  DIGOS_CENTER,
  haversineKm,
  isValidCoordinate,
  isWithinDigosServiceArea,
} from './lib/routing.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const BOOKING_SELECT = `
  SELECT
    b.*,
    pu.full_name AS passenger_name,
    pu.phone AS passenger_phone,
    pu.discount_type AS passenger_discount_type,
    d.toda_name,
    d.body_number,
    d.plate_number,
    d.mtop_number,
    d.gcash_name AS driver_gcash_name,
    d.gcash_number AS driver_gcash_number,
    d.current_lat AS driver_lat,
    d.current_lng AS driver_lng,
    d.last_ping_at AS driver_last_ping_at,
    du.full_name AS driver_name,
    du.phone AS driver_phone
  FROM bookings b
  JOIN users pu ON pu.id = b.passenger_id
  LEFT JOIN drivers d ON d.id = b.driver_id
  LEFT JOIN users du ON du.id = d.user_id
`;

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '').trim();
}

function maskPassengerName(fullName) {
  const parts = String(fullName || 'Commuter').trim().split(/\s+/);
  if (parts.length <= 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
}

function normalizeBookingRow(row) {
  if (!row) return null;
  return {
    ...row,
    distance_km: round2(row.distance_km),
    eta_minutes: Number(row.eta_minutes),
    base_fare_applied: round2(row.base_fare_applied),
    distance_fare_applied: round2(row.distance_fare_applied || 0),
    fuel_surcharge_applied: round2(row.fuel_surcharge_applied || 0),
    discount_applied: round2(row.discount_applied || 0),
    total_fare: round2(row.total_fare),
    gcash_payment_confirmed: Boolean(row.gcash_payment_confirmed),
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    dropoff_lat: Number(row.dropoff_lat),
    dropoff_lng: Number(row.dropoff_lng),
    driver_lat: row.driver_lat !== null && row.driver_lat !== undefined ? Number(row.driver_lat) : null,
    driver_lng: row.driver_lng !== null && row.driver_lng !== undefined ? Number(row.driver_lng) : null,
  };
}

function normalizeDriverRow(row) {
  if (!row) return null;
  return {
    ...row,
    is_online: Boolean(row.is_online),
    current_lat: row.current_lat !== null && row.current_lat !== undefined ? Number(row.current_lat) : null,
    current_lng: row.current_lng !== null && row.current_lng !== undefined ? Number(row.current_lng) : null,
  };
}

function normalizeFareMatrix(row) {
  if (!row) return null;
  return {
    ...row,
    base_fare: round2(row.base_fare),
    base_km: round2(row.base_km),
    succeeding_per_km: round2(row.succeeding_per_km),
    special_trip_multiplier: round2(row.special_trip_multiplier),
    is_active: Boolean(row.is_active),
  };
}

function normalizeFuelTier(row) {
  if (!row) return null;
  return {
    ...row,
    min_gas_price: round2(row.min_gas_price),
    max_gas_price: round2(row.max_gas_price),
    surcharge_amount: round2(row.surcharge_amount),
    is_active: Boolean(row.is_active),
  };
}

export async function createApp() {
  const db = await initDatabase();
  const app = express();

  const sseClients = new Map();
  let nextClientId = 1;

  function broadcastSse(eventName, data, predicate = () => true) {
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [id, client] of sseClients.entries()) {
      try {
        if (predicate(client)) {
          client.res.write(serialized);
        }
      } catch {
        sseClients.delete(id);
      }
    }
  }

  const isAdminLike = (c) => c.role === 'admin' || c.role === 'superadmin';

  const heartbeatInterval = setInterval(() => {
    for (const [id, client] of sseClients.entries()) {
      try {
        client.res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        sseClients.delete(id);
      }
    }
  }, 25000);
  heartbeatInterval.unref?.();

  app.set('etag', false);
  app.use(express.json({ limit: '1mb' }));
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(createAuthMiddleware(db));

  async function getActiveFareConfig() {
    const fareMatrix = normalizeFareMatrix(
      await db.queryOne(
        'SELECT * FROM fare_matrices WHERE is_active = $1 ORDER BY id DESC LIMIT 1',
        [true]
      )
    );
    const fuelTiersRes = await db.query(
      'SELECT * FROM fuel_tiers ORDER BY min_gas_price ASC, id ASC'
    );
    const fuelTiers = fuelTiersRes.rows.map(normalizeFuelTier);
    const activeFuelTier = fuelTiers.find((t) => t.is_active) || fuelTiers[0] || null;
    return { fareMatrix, activeFuelTier, fuelTiers };
  }

  async function getHydratedBooking(bookingId) {
    const row = await db.queryOne(`${BOOKING_SELECT} WHERE b.id = $1`, [bookingId]);
    return normalizeBookingRow(row);
  }

  async function getUserProfile(userId) {
    const user = await db.queryOne(
      `SELECT id, full_name, phone, email, role, discount_type, discount_id_ref,
              discount_verification_status, emergency_contact_name, emergency_contact_phone,
              phone_verified, is_verified, created_at
       FROM users WHERE id = $1`,
      [userId]
    );
    if (!user) return null;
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
      user.driver = normalizeDriverRow(driver);
    }
    return user;
  }

  // =========================================================================
  // HEALTH
  // =========================================================================
  app.get('/api/v1/health', (_req, res) => {
    res.json({
      status: 'ok',
      app: 'TuktukGo (DigosRide)',
      city: 'Digos City, Davao del Sur',
      db_engine: db.engine,
      timestamp: new Date().toISOString(),
    });
  });

  // =========================================================================
  // REAL-TIME SSE STREAM
  // =========================================================================
  app.get('/api/v1/stream', (req, res) => {
    const shareToken = typeof req.query.share_token === 'string' ? req.query.share_token.trim() : null;
    if (!req.user && !shareToken) {
      return res.status(401).json({ error: 'Authentication or share_token required for live stream.' });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const clientId = nextClientId++;
    const client = {
      id: clientId,
      res,
      userId: req.user?.id || null,
      role: req.user?.role || (shareToken ? 'public_tracker' : null),
      driverId: req.user?.driver?.id || null,
      shareToken: shareToken || null,
    };
    sseClients.set(clientId, client);

    res.write(
      `event: connected\ndata: ${JSON.stringify({
        clientId,
        role: client.role,
        timestamp: new Date().toISOString(),
      })}\n\n`
    );

    req.on('close', () => {
      sseClients.delete(clientId);
    });
  });

  // =========================================================================
  // SIMULATED PHONE OTP VERIFICATION
  // =========================================================================
  app.post('/api/v1/auth/send-otp', async (req, res, next) => {
    try {
      const cleanPhone = normalizePhone(req.body?.phone);
      if (cleanPhone.length < 10) {
        return res.status(400).json({
          error: 'Enter a valid Philippine mobile number (e.g., 0917-123-4567).',
        });
      }

      const code = String(crypto.randomInt(100000, 1000000));
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

      await db.query(
        `INSERT INTO phone_otps (phone, code, verified, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [cleanPhone, code, false, expiresAt]
      );

      return res.json({
        ok: true,
        phone: cleanPhone,
        otp_code: code,
        expires_at: expiresAt,
        simulated_sms: `[Simulated SMS] TuktukGo (DigosRide): Your 6-digit verification code is ${code}. Valid for 5 minutes.`,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/v1/auth/verify-otp', async (req, res, next) => {
    try {
      const cleanPhone = normalizePhone(req.body?.phone);
      const code = String(req.body?.code || '').trim();

      if (cleanPhone.length < 10 || !/^\d{6}$/.test(code)) {
        return res.status(400).json({ error: 'Enter a valid mobile number and 6-digit OTP code.' });
      }

      const record = await db.queryOne(
        `SELECT * FROM phone_otps WHERE phone = $1 ORDER BY id DESC LIMIT 1`,
        [cleanPhone]
      );

      if (!record || record.code !== code) {
        return res.status(400).json({ error: 'Invalid OTP code. Please check the simulated SMS code.' });
      }
      if (Date.parse(record.expires_at) < Date.now()) {
        return res.status(400).json({ error: 'OTP has expired. Please request a new code.' });
      }

      await db.query('UPDATE phone_otps SET verified = $1 WHERE id = $2', [true, record.id]);
      return res.json({ ok: true, verified: true, phone: cleanPhone });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // AUTHENTICATION
  // =========================================================================
  app.post('/api/v1/auth/register', async (req, res, next) => {
    try {
      const {
        full_name,
        phone,
        email,
        password,
        role = 'passenger',
        discount_type = 'none',
        toda_name,
        body_number,
        plate_number,
        mtop_number,
        gcash_name,
        gcash_number,
      } = req.body || {};

      const cleanName = String(full_name || '').trim();
      const cleanPhone = String(phone || '').trim();
      const normalizedPhone = normalizePhone(cleanPhone);
      const cleanEmail = String(email || '').trim().toLowerCase();
      const cleanPass = String(password || '');
      const cleanRole = role === 'driver' ? 'driver' : 'passenger';
      const cleanDiscount = cleanRole === 'passenger' ? normalizeDiscountType(discount_type) : 'none';

      if (cleanName.length < 2) {
        return res.status(400).json({ error: 'Full name must be at least 2 characters.' });
      }
      if (normalizedPhone.length < 7) {
        return res.status(400).json({ error: 'Please provide a valid mobile number.' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ error: 'Please provide a valid email address.' });
      }
      if (cleanPass.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
      }

      if (cleanRole === 'driver') {
        if (
          !String(toda_name || '').trim() ||
          !String(body_number || '').trim() ||
          !String(plate_number || '').trim() ||
          !String(mtop_number || '').trim()
        ) {
          return res.status(400).json({
            error: 'Drivers must provide TODA Name, Body Number, Plate Number, and MTOP Number.',
          });
        }
      }

      const existing = await db.queryOne('SELECT id FROM users WHERE email = $1', [cleanEmail]);
      if (existing) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }

      if (cleanRole === 'driver') {
        const dupDriver = await db.queryOne(
          'SELECT id FROM drivers WHERE body_number = $1 OR mtop_number = $2',
          [String(body_number).trim().toUpperCase(), String(mtop_number).trim().toUpperCase()]
        );
        if (dupDriver) {
          return res.status(409).json({
            error: 'A driver with that Body Number or MTOP Number is already registered.',
          });
        }
      }

      // Check if phone was OTP-verified recently
      const verifiedOtp = await db.queryOne(
        `SELECT id FROM phone_otps WHERE phone = $1 AND verified = $2 ORDER BY id DESC LIMIT 1`,
        [normalizedPhone, true]
      );
      const isPhoneVerified = Boolean(verifiedOtp);

      const discountStatus = cleanDiscount === 'none' ? 'none' : 'pending';

      const inserted = await db.queryOne(
        `INSERT INTO users (full_name, phone, email, password_hash, role, discount_type, discount_verification_status, phone_verified, is_verified)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          cleanName,
          cleanPhone,
          cleanEmail,
          hashPassword(cleanPass),
          cleanRole,
          cleanDiscount,
          discountStatus,
          isPhoneVerified,
          cleanRole === 'passenger',
        ]
      );

      if (cleanRole === 'driver') {
        await db.query(
          `INSERT INTO drivers (user_id, toda_name, body_number, plate_number, mtop_number, gcash_name, gcash_number, verification_status, is_online, current_lat, current_lng)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10)`,
          [
            inserted.id,
            String(toda_name).trim(),
            String(body_number).trim().toUpperCase(),
            String(plate_number).trim().toUpperCase(),
            String(mtop_number).trim().toUpperCase(),
            String(gcash_name || cleanName).trim(),
            String(gcash_number || cleanPhone).trim(),
            false,
            DIGOS_CENTER.lat,
            DIGOS_CENTER.lng,
          ]
        );
      }

      await writeAuditLog(db, inserted.id, 'USER_REGISTERED', {
        email: cleanEmail,
        role: cleanRole,
        discount_type: cleanDiscount,
        phone_verified: isPhoneVerified,
      });

      const user = await getUserProfile(inserted.id);
      setSessionCookie(res, { uid: user.id, role: user.role });

      if (cleanRole === 'driver') {
        broadcastSse(
          'driver_registered',
          { driver: user.driver, full_name: user.full_name },
          isAdminLike
        );
      }

      return res.status(201).json({ user });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/v1/auth/login', async (req, res, next) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
      }

      const userRow = await db.queryOne('SELECT * FROM users WHERE email = $1', [email]);
      if (!userRow || !verifyPassword(password, userRow.password_hash)) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      const user = await getUserProfile(userRow.id);
      setSessionCookie(res, { uid: user.id, role: user.role });
      return res.json({ user });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/v1/auth/logout', (_req, res) => {
    clearSessionCookie(res);
    return res.json({ ok: true });
  });

  app.get('/api/v1/auth/me', (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authenticated.' });
    }
    return res.json({ user: req.user });
  });

  // =========================================================================
  // USER & DRIVER PROFILES
  // =========================================================================
  app.patch('/api/v1/profile', requireAuth(), async (req, res, next) => {
    try {
      const {
        full_name,
        phone,
        emergency_contact_name,
        emergency_contact_phone,
        discount_type,
        discount_id_ref,
      } = req.body || {};

      const cleanName = full_name !== undefined ? String(full_name).trim() : req.user.full_name;
      const cleanPhone = phone !== undefined ? String(phone).trim() : req.user.phone;
      const cleanEmergName =
        emergency_contact_name !== undefined
          ? String(emergency_contact_name).trim() || null
          : req.user.emergency_contact_name;
      const cleanEmergPhone =
        emergency_contact_phone !== undefined
          ? String(emergency_contact_phone).trim() || null
          : req.user.emergency_contact_phone;
      const cleanDiscount =
        discount_type !== undefined
          ? normalizeDiscountType(discount_type)
          : req.user.discount_type;
      const cleanIdRef =
        discount_id_ref !== undefined
          ? String(discount_id_ref).trim().slice(0, 120) || null
          : req.user.discount_id_ref;

      if (cleanName.length < 2) {
        return res.status(400).json({ error: 'Full name must be at least 2 characters.' });
      }
      if (normalizePhone(cleanPhone).length < 7) {
        return res.status(400).json({ error: 'Please enter a valid mobile number.' });
      }

      let discStatus = 'none';
      if (cleanDiscount !== 'none') {
        discStatus = cleanIdRef ? 'verified' : 'pending';
      }

      await db.query(
        `UPDATE users
         SET full_name = $1, phone = $2, emergency_contact_name = $3,
             emergency_contact_phone = $4, discount_type = $5,
             discount_id_ref = $6, discount_verification_status = $7
         WHERE id = $8`,
        [
          cleanName,
          cleanPhone,
          cleanEmergName,
          cleanEmergPhone,
          cleanDiscount,
          cleanIdRef,
          discStatus,
          req.user.id,
        ]
      );

      await writeAuditLog(db, req.user.id, 'PROFILE_UPDATED', {
        discount_type: cleanDiscount,
        discount_verification_status: discStatus,
      });

      const user = await getUserProfile(req.user.id);
      return res.json({ user });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/v1/driver/profile', requireAuth(['driver']), async (req, res, next) => {
    try {
      const driver = req.user.driver;
      if (!driver) {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }
      const { phone, gcash_name, gcash_number } = req.body || {};
      const cleanPhone = phone !== undefined ? String(phone).trim() : req.user.phone;
      const cleanGcashName =
        gcash_name !== undefined ? String(gcash_name).trim() || null : driver.gcash_name;
      const cleanGcashNum =
        gcash_number !== undefined ? String(gcash_number).trim() || null : driver.gcash_number;

      if (normalizePhone(cleanPhone).length < 7) {
        return res.status(400).json({ error: 'Please provide a valid driver phone number.' });
      }

      await db.query('UPDATE users SET phone = $1 WHERE id = $2', [cleanPhone, req.user.id]);
      await db.query(
        'UPDATE drivers SET gcash_name = $1, gcash_number = $2 WHERE id = $3',
        [cleanGcashName, cleanGcashNum, driver.id]
      );

      await writeAuditLog(db, req.user.id, 'DRIVER_PROFILE_UPDATED', {
        driver_id: driver.id,
        gcash_number: cleanGcashNum,
      });

      const user = await getUserProfile(req.user.id);
      return res.json({ user });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // FARE ENGINE & ROUTING
  // =========================================================================
  app.get('/api/v1/fares/active', async (_req, res, next) => {
    try {
      const { fareMatrix, activeFuelTier, fuelTiers } = await getActiveFareConfig();
      res.json({
        fare_matrix: fareMatrix,
        active_fuel_tier: activeFuelTier,
        fuel_tiers: fuelTiers,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/v1/fares/estimate', async (req, res, next) => {
    try {
      const {
        pickup_lat,
        pickup_lng,
        dropoff_lat,
        dropoff_lng,
        trip_type = 'regular',
        discount_type,
      } = req.body || {};

      if (!isValidCoordinate(pickup_lat, pickup_lng) || !isValidCoordinate(dropoff_lat, dropoff_lng)) {
        return res.status(400).json({ error: 'Valid pickup and drop-off coordinates are required.' });
      }
      if (!isWithinDigosServiceArea(pickup_lat, pickup_lng) || !isWithinDigosServiceArea(dropoff_lat, dropoff_lng)) {
        return res.status(400).json({
          error: 'Coordinates must be within the Digos City / Davao del Sur service area.',
        });
      }

      const { fareMatrix, activeFuelTier } = await getActiveFareConfig();
      const route = await computeRoute(pickup_lat, pickup_lng, dropoff_lat, dropoff_lng);

      const effectiveDiscount =
        req.user && (req.user.role === 'passenger' || req.user.role === 'superadmin')
          ? req.user.discount_type
          : normalizeDiscountType(discount_type || 'none');

      const fare = computeFareBreakdown({
        distanceKm: route.distance_km,
        fareMatrix,
        fuelTier: activeFuelTier,
        discountType: effectiveDiscount,
        tripType: normalizeTripType(trip_type),
      });

      res.json({ route, fare });
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/v1/admin/fares', requireAuth(['admin']), async (req, res, next) => {
    try {
      const {
        ordinance_ref,
        base_fare,
        base_km,
        succeeding_per_km,
        special_trip_multiplier = 1.5,
        effective_date,
      } = req.body || {};

      const cleanRef = String(ordinance_ref || '').trim();
      const numBaseFare = round2(base_fare);
      const numBaseKm = round2(base_km);
      const numSucceeding = round2(succeeding_per_km);
      const numMultiplier = round2(special_trip_multiplier);
      const cleanDate = String(effective_date || new Date().toISOString().slice(0, 10)).trim();

      if (cleanRef.length < 3) {
        return res.status(400).json({ error: 'Ordinance reference is required.' });
      }
      if (!(numBaseFare > 0) || !(numBaseKm > 0) || numSucceeding < 0 || numMultiplier < 1) {
        return res.status(400).json({
          error: 'Base fare and base km must be > 0, succeeding/km >= 0, and special multiplier >= 1.',
        });
      }

      await db.query('UPDATE fare_matrices SET is_active = $1 WHERE is_active = $2', [false, true]);
      const created = await db.queryOne(
        `INSERT INTO fare_matrices (ordinance_ref, base_fare, base_km, succeeding_per_km, special_trip_multiplier, is_active, effective_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [cleanRef, numBaseFare, numBaseKm, numSucceeding, numMultiplier, true, cleanDate]
      );

      const fareMatrix = normalizeFareMatrix(created);
      await writeAuditLog(db, req.user.id, 'FARE_MATRIX_UPDATED', {
        fare_matrix_id: fareMatrix.id,
        ordinance_ref: fareMatrix.ordinance_ref,
        base_fare: fareMatrix.base_fare,
        base_km: fareMatrix.base_km,
        succeeding_per_km: fareMatrix.succeeding_per_km,
        special_trip_multiplier: fareMatrix.special_trip_multiplier,
      });

      const config = await getActiveFareConfig();
      broadcastSse('fare_updated', {
        fare_matrix: config.fareMatrix,
        active_fuel_tier: config.activeFuelTier,
        fuel_tiers: config.fuelTiers,
      });

      res.json({ fare_matrix: fareMatrix });
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/v1/admin/fuel-tiers/:id/activate', requireAuth(['admin']), async (req, res, next) => {
    try {
      const tierId = Number(req.params.id);
      if (!Number.isInteger(tierId)) {
        return res.status(400).json({ error: 'Invalid fuel tier ID.' });
      }

      const target = await db.queryOne('SELECT * FROM fuel_tiers WHERE id = $1', [tierId]);
      if (!target) {
        return res.status(404).json({ error: 'Fuel tier not found.' });
      }

      const previous = await db.queryOne('SELECT * FROM fuel_tiers WHERE is_active = $1 LIMIT 1', [true]);
      await db.query('UPDATE fuel_tiers SET is_active = $1', [false]);
      const updated = await db.queryOne(
        'UPDATE fuel_tiers SET is_active = $1 WHERE id = $2 RETURNING *',
        [true, tierId]
      );

      const activeTier = normalizeFuelTier(updated);
      await writeAuditLog(db, req.user.id, 'FUEL_TIER_ACTIVATED', {
        previous_tier: previous ? previous.label : null,
        new_tier: activeTier.label,
        surcharge_amount: activeTier.surcharge_amount,
      });

      const config = await getActiveFareConfig();
      broadcastSse('fare_updated', {
        fare_matrix: config.fareMatrix,
        active_fuel_tier: config.activeFuelTier,
        fuel_tiers: config.fuelTiers,
      });

      res.json({
        active_fuel_tier: activeTier,
        fuel_tiers: config.fuelTiers,
      });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // BOOKINGS & GCASH MANUAL PAYMENT
  // =========================================================================
  app.post('/api/v1/bookings', requireAuth(['passenger']), async (req, res, next) => {
    try {
      const {
        booking_type = 'now',
        scheduled_at = null,
        trip_type = 'regular',
        pickup_lat,
        pickup_lng,
        pickup_address,
        dropoff_lat,
        dropoff_lng,
        dropoff_address,
        payment_method = 'cash',
        gcash_ref_no = null,
      } = req.body || {};

      const cleanBookingType = booking_type === 'scheduled' ? 'scheduled' : 'now';
      const cleanTripType = normalizeTripType(trip_type);
      const cleanPayment = payment_method === 'gcash' ? 'gcash' : 'cash';
      const cleanPickupAddr = String(pickup_address || '').trim();
      const cleanDropoffAddr = String(dropoff_address || '').trim();
      const cleanGcashRef = cleanPayment === 'gcash' && gcash_ref_no ? String(gcash_ref_no).trim() : null;

      if (!isValidCoordinate(pickup_lat, pickup_lng) || !isValidCoordinate(dropoff_lat, dropoff_lng)) {
        return res.status(400).json({ error: 'Valid pickup and drop-off coordinates are required.' });
      }
      if (!isWithinDigosServiceArea(pickup_lat, pickup_lng) || !isWithinDigosServiceArea(dropoff_lat, dropoff_lng)) {
        return res.status(400).json({ error: 'Pickup and drop-off must be inside Digos City / Davao del Sur.' });
      }
      if (!cleanPickupAddr || !cleanDropoffAddr) {
        return res.status(400).json({ error: 'Pickup and drop-off addresses are required.' });
      }
      if (cleanBookingType === 'scheduled') {
        if (!scheduled_at || Number.isNaN(Date.parse(scheduled_at))) {
          return res.status(400).json({ error: 'Please select a valid scheduled pickup date and time.' });
        }
      }

      if (cleanBookingType === 'now') {
        const activeExisting = await db.queryOne(
          `SELECT id, status FROM bookings
           WHERE passenger_id = $1 AND booking_type = 'now'
             AND status IN ('requested', 'accepted', 'arriving', 'in_progress')
           LIMIT 1`,
          [req.user.id]
        );
        if (activeExisting) {
          return res.status(409).json({
            error: `You already have an active ride (#${activeExisting.id}, status: ${activeExisting.status}). Complete or cancel it first.`,
          });
        }
      }

      const { fareMatrix, activeFuelTier } = await getActiveFareConfig();
      const route = await computeRoute(pickup_lat, pickup_lng, dropoff_lat, dropoff_lng);
      const fare = computeFareBreakdown({
        distanceKm: route.distance_km,
        fareMatrix,
        fuelTier: activeFuelTier,
        discountType: req.user.discount_type,
        tripType: cleanTripType,
      });

      const shareToken = generateShareToken();
      const nowIso = new Date().toISOString();

      const inserted = await db.queryOne(
        `INSERT INTO bookings (
          passenger_id, driver_id, booking_type, scheduled_at, trip_type,
          pickup_lat, pickup_lng, pickup_address,
          dropoff_lat, dropoff_lng, dropoff_address,
          distance_km, eta_minutes,
          base_fare_applied, distance_fare_applied, fuel_surcharge_applied,
          discount_applied, total_fare,
          payment_method, gcash_ref_no, gcash_payment_confirmed, status, share_token, created_at, updated_at
        ) VALUES (
          $1, NULL, $2, $3, $4,
          $5, $6, $7,
          $8, $9, $10,
          $11, $12,
          $13, $14, $15,
          $16, $17,
          $18, $19, $20, 'requested', $21, $22, $23
        ) RETURNING id`,
        [
          req.user.id,
          cleanBookingType,
          cleanBookingType === 'scheduled' ? new Date(scheduled_at).toISOString() : null,
          cleanTripType,
          Number(pickup_lat),
          Number(pickup_lng),
          cleanPickupAddr,
          Number(dropoff_lat),
          Number(dropoff_lng),
          cleanDropoffAddr,
          fare.distance_km,
          route.eta_minutes,
          fare.base_fare_applied,
          fare.distance_fare_applied,
          fare.fuel_surcharge_applied,
          fare.discount_applied,
          fare.total_fare,
          cleanPayment,
          cleanGcashRef,
          false,
          shareToken,
          nowIso,
          nowIso,
        ]
      );

      const booking = await getHydratedBooking(inserted.id);

      await writeAuditLog(db, req.user.id, 'BOOKING_CREATED', {
        booking_id: booking.id,
        booking_type: booking.booking_type,
        payment_method: booking.payment_method,
        distance_km: booking.distance_km,
        total_fare: booking.total_fare,
        ordinance_ref: fare.ordinance_ref,
        fuel_tier: fare.fuel_tier_label,
      });

      broadcastSse(
        'booking_created',
        { booking },
        (c) => isAdminLike(c) || c.role === 'driver' || c.userId === req.user.id
      );

      res.status(201).json({ booking, fare, route });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/v1/bookings', requireAuth(), async (req, res, next) => {
    try {
      const requestedView =
        req.user.role === 'superadmin' && ['passenger', 'driver', 'admin'].includes(req.query.as)
          ? req.query.as
          : req.user.role;

      if (requestedView === 'passenger') {
        const result = await db.query(
          `${BOOKING_SELECT} WHERE b.passenger_id = $1 ORDER BY b.created_at DESC LIMIT 50`,
          [req.user.id]
        );
        const onlineDriversRes = await db.query(
          `SELECT d.id, d.toda_name, d.body_number, d.plate_number, d.mtop_number,
                  d.gcash_name, d.gcash_number, d.current_lat, d.current_lng, d.is_online, d.last_ping_at,
                  u.full_name AS driver_name
           FROM drivers d
           JOIN users u ON u.id = d.user_id
           WHERE d.verification_status = 'verified' AND d.is_online = $1`,
          [true]
        );
        return res.json({
          bookings: result.rows.map(normalizeBookingRow),
          online_drivers: onlineDriversRes.rows.map(normalizeDriverRow),
        });
      }

      if (requestedView === 'driver') {
        const driver = req.user.driver;
        if (!driver) {
          return res.status(404).json({ error: 'Driver profile not found.' });
        }
        const ownRes = await db.query(
          `${BOOKING_SELECT} WHERE b.driver_id = $1 ORDER BY b.created_at DESC LIMIT 50`,
          [driver.id]
        );
        const queueRes = await db.query(
          `${BOOKING_SELECT} WHERE b.status = 'requested' AND b.driver_id IS NULL ORDER BY b.created_at ASC LIMIT 30`
        );

        const dLat = driver.current_lat ?? DIGOS_CENTER.lat;
        const dLng = driver.current_lng ?? DIGOS_CENTER.lng;
        const queue = queueRes.rows.map((r) => {
          const norm = normalizeBookingRow(r);
          norm.pickup_distance_km = round2(
            haversineKm(dLat, dLng, norm.pickup_lat, norm.pickup_lng)
          );
          return norm;
        });

        const ownBookings = ownRes.rows.map(normalizeBookingRow);
        const todayPrefix = new Date().toISOString().slice(0, 10);
        const completedToday = ownBookings.filter(
          (b) => b.status === 'completed' && String(b.updated_at || b.created_at).startsWith(todayPrefix)
        );
        const cashPhp = round2(
          completedToday
            .filter((b) => b.payment_method !== 'gcash')
            .reduce((sum, b) => sum + Number(b.total_fare || 0), 0)
        );
        const gcashPhp = round2(
          completedToday
            .filter((b) => b.payment_method === 'gcash')
            .reduce((sum, b) => sum + Number(b.total_fare || 0), 0)
        );
        const earningsTotal = round2(cashPhp + gcashPhp);

        return res.json({
          driver,
          bookings: ownBookings,
          queue,
          earnings_today: {
            trips: completedToday.length,
            cash_php: cashPhp,
            gcash_php: gcashPhp,
            total_php: earningsTotal,
          },
        });
      }

      // Admin / Superadmin overview list
      const allRes = await db.query(`${BOOKING_SELECT} ORDER BY b.created_at DESC LIMIT 100`);
      return res.json({ bookings: allRes.rows.map(normalizeBookingRow) });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/v1/bookings/:id/accept', requireAuth(['driver']), async (req, res, next) => {
    try {
      const bookingId = Number(req.params.id);
      if (!Number.isInteger(bookingId)) {
        return res.status(400).json({ error: 'Invalid booking ID.' });
      }
      const driver = req.user.driver;
      if (!driver) {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }
      if (driver.verification_status !== 'verified') {
        return res.status(403).json({
          error: `Your driver account is "${driver.verification_status}". LGU Admin verification is required before accepting rides.`,
        });
      }

      const activeDriverTrip = await db.queryOne(
        `SELECT id, status FROM bookings
         WHERE driver_id = $1 AND status IN ('accepted', 'arriving', 'in_progress')
         LIMIT 1`,
        [driver.id]
      );
      if (activeDriverTrip) {
        return res.status(409).json({
          error: `Complete your active trip (#${activeDriverTrip.id}) before accepting another ride.`,
        });
      }

      const nowIso = new Date().toISOString();
      const updated = await db.queryOne(
        `UPDATE bookings
         SET driver_id = $1, status = 'accepted', updated_at = $2
         WHERE id = $3 AND status = 'requested' AND driver_id IS NULL
         RETURNING id`,
        [driver.id, nowIso, bookingId]
      );

      if (!updated) {
        return res.status(409).json({
          error: 'Booking is no longer available (already accepted or cancelled).',
        });
      }

      const lat = driver.current_lat ?? DIGOS_CENTER.lat;
      const lng = driver.current_lng ?? DIGOS_CENTER.lng;
      await db.query(
        `UPDATE drivers SET is_online = $1, current_lat = $2, current_lng = $3, last_ping_at = $4 WHERE id = $5`,
        [true, lat, lng, nowIso, driver.id]
      );
      await db.query(
        `INSERT INTO trip_locations (booking_id, lat, lng, recorded_at) VALUES ($1, $2, $3, $4)`,
        [bookingId, lat, lng, nowIso]
      );

      const booking = await getHydratedBooking(bookingId);
      await writeAuditLog(db, req.user.id, 'BOOKING_ACCEPTED', {
        booking_id: booking.id,
        driver_id: driver.id,
        body_number: driver.body_number,
      });

      broadcastSse(
        'booking_updated',
        { booking },
        (c) =>
          isAdminLike(c) ||
          c.role === 'driver' ||
          c.userId === booking.passenger_id ||
          c.shareToken === booking.share_token
      );

      res.json({ booking });
    } catch (err) {
      next(err);
    }
  });

  // Passenger updates GCash reference number before/during active trip
  app.patch('/api/v1/bookings/:id/gcash', requireAuth(['passenger']), async (req, res, next) => {
    try {
      const bookingId = Number(req.params.id);
      const refNo = String(req.body?.gcash_ref_no || '').trim();
      if (!Number.isInteger(bookingId)) {
        return res.status(400).json({ error: 'Invalid booking ID.' });
      }
      if (refNo.length < 4) {
        return res.status(400).json({ error: 'Please enter a valid GCash Reference Number (at least 4 characters).' });
      }

      const existing = await getHydratedBooking(bookingId);
      if (!existing) {
        return res.status(404).json({ error: 'Booking not found.' });
      }
      if (req.user.role !== 'superadmin' && existing.passenger_id !== req.user.id) {
        return res.status(403).json({ error: 'You can only update GCash details for your own trip.' });
      }
      if (['completed', 'cancelled'].includes(existing.status)) {
        return res.status(400).json({ error: 'Cannot update GCash reference on a finished trip.' });
      }

      const nowIso = new Date().toISOString();
      await db.query(
        `UPDATE bookings
         SET payment_method = 'gcash', gcash_ref_no = $1, updated_at = $2
         WHERE id = $3`,
        [refNo, nowIso, bookingId]
      );

      const booking = await getHydratedBooking(bookingId);
      await writeAuditLog(db, req.user.id, 'GCASH_REF_SUBMITTED', {
        booking_id: booking.id,
        gcash_ref_no: refNo,
      });

      broadcastSse(
        'booking_updated',
        { booking },
        (c) =>
          isAdminLike(c) ||
          c.userId === booking.passenger_id ||
          (booking.driver_id && c.driverId === booking.driver_id) ||
          c.shareToken === booking.share_token
      );

      res.json({ booking });
    } catch (err) {
      next(err);
    }
  });

  // Driver confirms GCash payment received before completing trip
  app.patch('/api/v1/bookings/:id/confirm-payment', requireAuth(['driver']), async (req, res, next) => {
    try {
      const bookingId = Number(req.params.id);
      const confirmed = req.body?.confirmed !== undefined ? Boolean(req.body.confirmed) : true;
      if (!Number.isInteger(bookingId)) {
        return res.status(400).json({ error: 'Invalid booking ID.' });
      }

      const existing = await getHydratedBooking(bookingId);
      if (!existing) {
        return res.status(404).json({ error: 'Booking not found.' });
      }
      if (req.user.role !== 'superadmin' && (!req.user.driver || existing.driver_id !== req.user.driver.id)) {
        return res.status(403).json({ error: 'Only the assigned driver can confirm payment.' });
      }

      const nowIso = new Date().toISOString();
      await db.query(
        `UPDATE bookings
         SET gcash_payment_confirmed = $1, gcash_confirmed_at = $2, updated_at = $3
         WHERE id = $4`,
        [confirmed, confirmed ? nowIso : null, nowIso, bookingId]
      );

      const booking = await getHydratedBooking(bookingId);
      await writeAuditLog(db, req.user.id, 'GCASH_PAYMENT_CONFIRMED', {
        booking_id: booking.id,
        confirmed,
        gcash_ref_no: booking.gcash_ref_no,
      });

      broadcastSse(
        'booking_updated',
        { booking },
        (c) =>
          isAdminLike(c) ||
          c.userId === booking.passenger_id ||
          (booking.driver_id && c.driverId === booking.driver_id) ||
          c.shareToken === booking.share_token
      );

      res.json({ booking });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/v1/bookings/:id/status', requireAuth(), async (req, res, next) => {
    try {
      const bookingId = Number(req.params.id);
      const nextStatus = String(req.body?.status || '').trim();
      const validStatuses = ['arriving', 'in_progress', 'completed', 'cancelled'];
      if (!Number.isInteger(bookingId) || !validStatuses.includes(nextStatus)) {
        return res.status(400).json({ error: 'Invalid booking ID or target status.' });
      }

      const existing = await getHydratedBooking(bookingId);
      if (!existing) {
        return res.status(404).json({ error: 'Booking not found.' });
      }

      const role = req.user.role;
      const allowedTransitions = {
        requested: ['cancelled'],
        accepted: ['arriving', 'in_progress', 'cancelled'],
        arriving: ['in_progress', 'cancelled'],
        in_progress: ['completed', 'cancelled'],
        completed: [],
        cancelled: [],
      };

      if (!allowedTransitions[existing.status]?.includes(nextStatus)) {
        return res.status(400).json({
          error: `Cannot transition booking from "${existing.status}" to "${nextStatus}".`,
        });
      }

      if (role === 'passenger') {
        if (existing.passenger_id !== req.user.id) {
          return res.status(403).json({ error: 'You can only manage your own bookings.' });
        }
        if (nextStatus !== 'cancelled' || !['requested', 'accepted'].includes(existing.status)) {
          return res.status(403).json({
            error: 'Passengers can only cancel bookings before the driver arrives.',
          });
        }
      } else if (role === 'driver') {
        if (!req.user.driver || existing.driver_id !== req.user.driver.id) {
          return res.status(403).json({ error: 'You are not assigned to this booking.' });
        }
      }

      if (
        nextStatus === 'completed' &&
        existing.payment_method === 'gcash' &&
        !existing.gcash_payment_confirmed
      ) {
        return res.status(400).json({
          error: 'Please toggle "Confirm Payment Received" for this GCash ride before completing the trip.',
        });
      }

      const nowIso = new Date().toISOString();
      await db.query(
        'UPDATE bookings SET status = $1, updated_at = $2 WHERE id = $3',
        [nextStatus, nowIso, bookingId]
      );

      if (nextStatus === 'completed' && existing.driver_id) {
        await db.query(
          `INSERT INTO trip_locations (booking_id, lat, lng, recorded_at) VALUES ($1, $2, $3, $4)`,
          [bookingId, existing.dropoff_lat, existing.dropoff_lng, nowIso]
        );
        await db.query(
          `UPDATE drivers SET current_lat = $1, current_lng = $2, last_ping_at = $3 WHERE id = $4`,
          [existing.dropoff_lat, existing.dropoff_lng, nowIso, existing.driver_id]
        );
      }

      const booking = await getHydratedBooking(bookingId);
      await writeAuditLog(db, req.user.id, 'BOOKING_STATUS_CHANGED', {
        booking_id: booking.id,
        from: existing.status,
        to: nextStatus,
      });

      broadcastSse(
        'booking_updated',
        { booking },
        (c) =>
          isAdminLike(c) ||
          c.role === 'driver' ||
          c.userId === booking.passenger_id ||
          c.shareToken === booking.share_token
      );

      res.json({ booking });
    } catch (err) {
      next(err);
    }
  });

  // PUBLIC read-only live trip link
  app.get('/api/v1/bookings/share/:token', async (req, res, next) => {
    try {
      const token = String(req.params.token || '').trim();
      if (!token) {
        return res.status(400).json({ error: 'Share token is required.' });
      }

      const row = await db.queryOne(`${BOOKING_SELECT} WHERE b.share_token = $1`, [token]);
      if (!row) {
        return res.status(404).json({ error: 'Shared trip not found or link has expired.' });
      }

      const booking = normalizeBookingRow(row);
      const trailRes = await db.query(
        'SELECT lat, lng, recorded_at FROM trip_locations WHERE booking_id = $1 ORDER BY id ASC LIMIT 200',
        [booking.id]
      );
      const sosRes = await db.query(
        `SELECT id, lat, lng, message, status, created_at
         FROM sos_alerts WHERE booking_id = $1 ORDER BY created_at DESC LIMIT 5`,
        [booking.id]
      );

      res.json({
        trip: {
          id: booking.id,
          share_token: booking.share_token,
          status: booking.status,
          booking_type: booking.booking_type,
          scheduled_at: booking.scheduled_at,
          trip_type: booking.trip_type,
          passenger_display_name: maskPassengerName(booking.passenger_name),
          pickup_lat: booking.pickup_lat,
          pickup_lng: booking.pickup_lng,
          pickup_address: booking.pickup_address,
          dropoff_lat: booking.dropoff_lat,
          dropoff_lng: booking.dropoff_lng,
          dropoff_address: booking.dropoff_address,
          distance_km: booking.distance_km,
          eta_minutes: booking.eta_minutes,
          base_fare_applied: booking.base_fare_applied,
          distance_fare_applied: booking.distance_fare_applied,
          fuel_surcharge_applied: booking.fuel_surcharge_applied,
          discount_applied: booking.discount_applied,
          total_fare: booking.total_fare,
          payment_method: booking.payment_method,
          driver: booking.driver_id
            ? {
                name: booking.driver_name,
                toda_name: booking.toda_name,
                body_number: booking.body_number,
                plate_number: booking.plate_number,
                mtop_number: booking.mtop_number,
                lat: booking.driver_lat,
                lng: booking.driver_lng,
                last_ping_at: booking.driver_last_ping_at,
              }
            : null,
          created_at: booking.created_at,
          updated_at: booking.updated_at,
        },
        trail: trailRes.rows.map((p) => ({
          lat: Number(p.lat),
          lng: Number(p.lng),
          recorded_at: p.recorded_at,
        })),
        sos_alerts: sosRes.rows,
      });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // DRIVER GPS & PRESENCE
  // =========================================================================
  app.patch('/api/v1/driver/status', requireAuth(['driver']), async (req, res, next) => {
    try {
      const driver = req.user.driver;
      if (!driver) {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }
      const nextOnline = Boolean(req.body?.is_online);
      if (nextOnline && driver.verification_status !== 'verified') {
        return res.status(403).json({
          error: `Cannot go online while account status is "${driver.verification_status}". Please wait for LGU Admin verification.`,
        });
      }

      const lat = isValidCoordinate(req.body?.lat, req.body?.lng)
        ? Number(req.body.lat)
        : driver.current_lat ?? DIGOS_CENTER.lat;
      const lng = isValidCoordinate(req.body?.lat, req.body?.lng)
        ? Number(req.body.lng)
        : driver.current_lng ?? DIGOS_CENTER.lng;
      const nowIso = new Date().toISOString();

      const updated = await db.queryOne(
        `UPDATE drivers
         SET is_online = $1, current_lat = $2, current_lng = $3, last_ping_at = $4
         WHERE id = $5 RETURNING *`,
        [nextOnline, lat, lng, nowIso, driver.id]
      );
      const normDriver = normalizeDriverRow(updated);
      normDriver.driver_name = req.user.full_name;

      broadcastSse(
        'driver_status',
        { driver: normDriver },
        (c) => isAdminLike(c) || c.role === 'passenger' || c.userId === req.user.id
      );

      res.json({ driver: normDriver });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/v1/driver/location', requireAuth(['driver']), async (req, res, next) => {
    try {
      const driver = req.user.driver;
      if (!driver) {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }
      const { lat, lng } = req.body || {};
      if (!isValidCoordinate(lat, lng)) {
        return res.status(400).json({ error: 'Valid lat and lng coordinates are required.' });
      }

      const numLat = Number(lat);
      const numLng = Number(lng);
      const nowIso = new Date().toISOString();

      await db.query(
        `UPDATE drivers SET current_lat = $1, current_lng = $2, last_ping_at = $3 WHERE id = $4`,
        [numLat, numLng, nowIso, driver.id]
      );

      const activeBooking = await db.queryOne(
        `SELECT id, passenger_id, status, share_token, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
         FROM bookings
         WHERE driver_id = $1 AND status IN ('accepted', 'arriving', 'in_progress')
         ORDER BY updated_at DESC LIMIT 1`,
        [driver.id]
      );

      let liveEtaMinutes = null;
      if (activeBooking) {
        await db.query(
          `INSERT INTO trip_locations (booking_id, lat, lng, recorded_at) VALUES ($1, $2, $3, $4)`,
          [activeBooking.id, numLat, numLng, nowIso]
        );
        const targetLat =
          activeBooking.status === 'in_progress'
            ? Number(activeBooking.dropoff_lat)
            : Number(activeBooking.pickup_lat);
        const targetLng =
          activeBooking.status === 'in_progress'
            ? Number(activeBooking.dropoff_lng)
            : Number(activeBooking.pickup_lng);
        const remKm = haversineKm(numLat, numLng, targetLat, targetLng) * 1.2;
        liveEtaMinutes = Math.max(1, Math.ceil((remKm / 18) * 60));
      }

      const payload = {
        driver_id: driver.id,
        driver_name: req.user.full_name,
        toda_name: driver.toda_name,
        body_number: driver.body_number,
        lat: numLat,
        lng: numLng,
        recorded_at: nowIso,
        booking_id: activeBooking ? activeBooking.id : null,
        share_token: activeBooking ? activeBooking.share_token : null,
        live_eta_minutes: liveEtaMinutes,
      };

      broadcastSse(
        'driver_location',
        payload,
        (c) =>
          isAdminLike(c) ||
          c.role === 'passenger' ||
          c.userId === req.user.id ||
          (activeBooking && c.shareToken === activeBooking.share_token)
      );

      res.json({ ok: true, location: payload });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // SAFETY (SOS) & COMPLAINTS
  // =========================================================================
  app.post('/api/v1/sos', requireAuth(['passenger', 'driver']), async (req, res, next) => {
    try {
      const { booking_id = null, lat, lng, message } = req.body || {};
      let resolvedBooking = null;
      if (booking_id) {
        resolvedBooking = await getHydratedBooking(Number(booking_id));
      }

      const safeLat = isValidCoordinate(lat, lng)
        ? Number(lat)
        : resolvedBooking?.driver_lat ?? resolvedBooking?.pickup_lat ?? DIGOS_CENTER.lat;
      const safeLng = isValidCoordinate(lat, lng)
        ? Number(lng)
        : resolvedBooking?.driver_lng ?? resolvedBooking?.pickup_lng ?? DIGOS_CENTER.lng;
      const safeMessage =
        String(message || '').trim() ||
        'Emergency SOS triggered — immediate assistance requested in Digos City.';

      const inserted = await db.queryOne(
        `INSERT INTO sos_alerts (booking_id, triggered_by, lat, lng, message, status)
         VALUES ($1, $2, $3, $4, $5, 'active') RETURNING *`,
        [resolvedBooking ? resolvedBooking.id : null, req.user.id, safeLat, safeLng, safeMessage]
      );

      const alertPayload = {
        ...inserted,
        lat: Number(inserted.lat),
        lng: Number(inserted.lng),
        triggered_by_name: req.user.full_name,
        triggered_by_phone: req.user.phone,
        triggered_by_role: req.user.role,
        body_number: resolvedBooking?.body_number || req.user.driver?.body_number || null,
        toda_name: resolvedBooking?.toda_name || req.user.driver?.toda_name || null,
        share_token: resolvedBooking?.share_token || null,
      };

      await writeAuditLog(db, req.user.id, 'SOS_TRIGGERED', {
        sos_id: inserted.id,
        booking_id: inserted.booking_id,
        lat: safeLat,
        lng: safeLng,
        message: safeMessage,
      });

      broadcastSse(
        'sos_triggered',
        { alert: alertPayload },
        (c) =>
          isAdminLike(c) ||
          c.userId === req.user.id ||
          (resolvedBooking &&
            (c.userId === resolvedBooking.passenger_id ||
              c.driverId === resolvedBooking.driver_id ||
              c.shareToken === resolvedBooking.share_token))
      );

      res.status(201).json({ alert: alertPayload });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/v1/admin/sos/:id/resolve', requireAuth(['admin']), async (req, res, next) => {
    try {
      const sosId = Number(req.params.id);
      if (!Number.isInteger(sosId)) {
        return res.status(400).json({ error: 'Invalid SOS alert ID.' });
      }
      const existing = await db.queryOne('SELECT * FROM sos_alerts WHERE id = $1', [sosId]);
      if (!existing) {
        return res.status(404).json({ error: 'SOS alert not found.' });
      }

      const nowIso = new Date().toISOString();
      const updated = await db.queryOne(
        `UPDATE sos_alerts
         SET status = 'resolved', resolved_by = $1, resolved_at = $2
         WHERE id = $3 RETURNING *`,
        [req.user.id, nowIso, sosId]
      );

      await writeAuditLog(db, req.user.id, 'SOS_RESOLVED', {
        sos_id: sosId,
        booking_id: existing.booking_id,
      });

      broadcastSse('sos_resolved', { alert: updated });
      res.json({ alert: updated });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/v1/complaints', requireAuth(['passenger', 'driver']), async (req, res, next) => {
    try {
      const { booking_id = null, category, description } = req.body || {};
      const cleanCategory = String(category || '').trim();
      const cleanDesc = String(description || '').trim();

      if (cleanCategory.length < 2) {
        return res.status(400).json({ error: 'Please select an incident or complaint category.' });
      }
      if (cleanDesc.length < 5) {
        return res.status(400).json({ error: 'Please provide details of the incident (at least 5 characters).' });
      }

      let driverId = null;
      let validBookingId = null;
      if (booking_id) {
        const b = await db.queryOne('SELECT id, driver_id FROM bookings WHERE id = $1', [Number(booking_id)]);
        if (b) {
          validBookingId = b.id;
          driverId = b.driver_id;
        }
      }

      const inserted = await db.queryOne(
        `INSERT INTO incidents_complaints (booking_id, reporter_id, driver_id, category, description, status)
         VALUES ($1, $2, $3, $4, $5, 'open') RETURNING *`,
        [validBookingId, req.user.id, driverId, cleanCategory, cleanDesc]
      );

      await writeAuditLog(db, req.user.id, 'COMPLAINT_FILED', {
        complaint_id: inserted.id,
        booking_id: validBookingId,
        category: cleanCategory,
      });

      broadcastSse(
        'complaint_created',
        { complaint: { ...inserted, reporter_name: req.user.full_name } },
        (c) => isAdminLike(c) || c.userId === req.user.id
      );

      res.status(201).json({ complaint: inserted });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/v1/admin/complaints/:id/resolve', requireAuth(['admin']), async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const status = String(req.body?.status || 'resolved').trim();
      const notes = String(req.body?.resolution_notes || '').trim();
      if (!Number.isInteger(id) || !['investigating', 'resolved', 'dismissed'].includes(status)) {
        return res.status(400).json({ error: 'Invalid complaint ID or status.' });
      }
      const existing = await db.queryOne('SELECT * FROM incidents_complaints WHERE id = $1', [id]);
      if (!existing) {
        return res.status(404).json({ error: 'Complaint not found.' });
      }
      const nowIso = new Date().toISOString();
      const updated = await db.queryOne(
        `UPDATE incidents_complaints
         SET status = $1, resolution_notes = $2, updated_at = $3
         WHERE id = $4 RETURNING *`,
        [status, notes || null, nowIso, id]
      );

      await writeAuditLog(db, req.user.id, 'COMPLAINT_UPDATED', {
        complaint_id: id,
        status,
        resolution_notes: notes,
      });

      broadcastSse('complaint_updated', { complaint: updated }, isAdminLike);
      res.json({ complaint: updated });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // ADMIN & SUPERADMIN OVERVIEWS + DRIVER VERIFICATION
  // =========================================================================
  app.get('/api/v1/admin/overview', requireAuth(['admin']), async (_req, res, next) => {
    try {
      const [
        fareConfig,
        bookingsRes,
        driversRes,
        sosRes,
        complaintsRes,
        auditRes,
        userCountsRes,
      ] = await Promise.all([
        getActiveFareConfig(),
        db.query(`${BOOKING_SELECT} ORDER BY b.created_at DESC LIMIT 80`),
        db.query(`
          SELECT d.*, u.full_name, u.phone, u.email, u.created_at AS user_created_at
          FROM drivers d
          JOIN users u ON u.id = d.user_id
          ORDER BY
            CASE d.verification_status WHEN 'pending' THEN 0 WHEN 'verified' THEN 1 ELSE 2 END,
            d.id DESC
        `),
        db.query(`
          SELECT s.*, u.full_name AS triggered_by_name, u.phone AS triggered_by_phone, u.role AS triggered_by_role,
                 b.pickup_address, b.dropoff_address, b.share_token,
                 d.body_number, d.toda_name
          FROM sos_alerts s
          JOIN users u ON u.id = s.triggered_by
          LEFT JOIN bookings b ON b.id = s.booking_id
          LEFT JOIN drivers d ON d.id = b.driver_id
          ORDER BY CASE s.status WHEN 'active' THEN 0 ELSE 1 END, s.created_at DESC
          LIMIT 50
        `),
        db.query(`
          SELECT c.*, ru.full_name AS reporter_name, ru.phone AS reporter_phone,
                 d.body_number, d.toda_name, du.full_name AS driver_name
          FROM incidents_complaints c
          JOIN users ru ON ru.id = c.reporter_id
          LEFT JOIN drivers d ON d.id = c.driver_id
          LEFT JOIN users du ON du.id = d.user_id
          ORDER BY CASE c.status WHEN 'open' THEN 0 WHEN 'investigating' THEN 1 ELSE 2 END, c.created_at DESC
          LIMIT 50
        `),
        db.query(`
          SELECT l.*, u.full_name AS actor_name, u.role AS actor_role, u.email AS actor_email
          FROM system_audit_logs l
          LEFT JOIN users u ON u.id = l.actor_id
          ORDER BY l.id DESC
          LIMIT 100
        `),
        db.query('SELECT role, COUNT(*) AS count FROM users GROUP BY role'),
      ]);

      const bookings = bookingsRes.rows.map(normalizeBookingRow);
      const drivers = driversRes.rows.map(normalizeDriverRow);
      const sosAlerts = sosRes.rows.map((s) => ({ ...s, lat: Number(s.lat), lng: Number(s.lng) }));

      const activeTrips = bookings.filter((b) =>
        ['requested', 'accepted', 'arriving', 'in_progress'].includes(b.status)
      );
      const completedTrips = bookings.filter((b) => b.status === 'completed');
      const totalGrossFare = round2(
        completedTrips.reduce((sum, b) => sum + Number(b.total_fare || 0), 0)
      );

      res.json({
        kpis: {
          active_trips: activeTrips.length,
          online_drivers: drivers.filter((d) => d.is_online && d.verification_status === 'verified').length,
          verified_drivers: drivers.filter((d) => d.verification_status === 'verified').length,
          pending_drivers: drivers.filter((d) => d.verification_status === 'pending').length,
          active_sos: sosAlerts.filter((s) => s.status === 'active').length,
          open_complaints: complaintsRes.rows.filter((c) => ['open', 'investigating'].includes(c.status)).length,
          completed_trips: completedTrips.length,
          completed_fare_volume_php: totalGrossFare,
          user_counts: userCountsRes.rows,
        },
        fare_matrix: fareConfig.fareMatrix,
        active_fuel_tier: fareConfig.activeFuelTier,
        fuel_tiers: fareConfig.fuelTiers,
        active_trips: activeTrips,
        bookings,
        drivers,
        sos_alerts: sosAlerts,
        complaints: complaintsRes.rows,
        audit_logs: auditRes.rows,
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/v1/superadmin/overview', requireAuth(['superadmin']), async (_req, res, next) => {
    try {
      const [
        fareConfig,
        onlineDrvRow,
        activeBookRes,
        openSosRes,
        recentComplaintsRes,
      ] = await Promise.all([
        getActiveFareConfig(),
        db.queryOne(
          `SELECT COUNT(*) AS count FROM drivers WHERE verification_status = 'verified' AND is_online = $1`,
          [true]
        ),
        db.query(
          `${BOOKING_SELECT} WHERE b.status IN ('requested', 'accepted', 'arriving', 'in_progress') ORDER BY b.created_at DESC LIMIT 20`
        ),
        db.query(`
          SELECT s.*, u.full_name AS triggered_by_name, u.phone AS triggered_by_phone
          FROM sos_alerts s
          JOIN users u ON u.id = s.triggered_by
          WHERE s.status = 'active'
          ORDER BY s.created_at DESC LIMIT 20
        `),
        db.query(`
          SELECT c.*, ru.full_name AS reporter_name, d.body_number, d.toda_name
          FROM incidents_complaints c
          JOIN users ru ON ru.id = c.reporter_id
          LEFT JOIN drivers d ON d.id = c.driver_id
          ORDER BY c.created_at DESC LIMIT 10
        `),
      ]);

      res.json({
        counts: {
          online_drivers: Number(onlineDrvRow?.count || 0),
          active_bookings: activeBookRes.rows.length,
          open_sos_alerts: openSosRes.rows.length,
          recent_complaints: recentComplaintsRes.rows.length,
        },
        fare_matrix: fareConfig.fareMatrix,
        active_fuel_tier: fareConfig.activeFuelTier,
        active_bookings: activeBookRes.rows.map(normalizeBookingRow),
        open_sos_alerts: openSosRes.rows,
        recent_complaints: recentComplaintsRes.rows,
      });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/v1/admin/drivers/:id/verify', requireAuth(['admin']), async (req, res, next) => {
    try {
      const driverId = Number(req.params.id);
      const status = String(req.body?.verification_status || '').trim();
      const allowed = ['verified', 'rejected', 'suspended', 'pending'];

      if (!Number.isInteger(driverId) || !allowed.includes(status)) {
        return res.status(400).json({ error: 'Invalid driver ID or verification_status.' });
      }

      const existing = await db.queryOne('SELECT * FROM drivers WHERE id = $1', [driverId]);
      if (!existing) {
        return res.status(404).json({ error: 'Driver not found.' });
      }

      const forceOffline = status !== 'verified';
      const updated = await db.queryOne(
        `UPDATE drivers
         SET verification_status = $1,
             is_online = CASE WHEN $2 THEN $3 ELSE is_online END
         WHERE id = $4 RETURNING *`,
        [status, forceOffline, false, driverId]
      );

      await db.query('UPDATE users SET is_verified = $1 WHERE id = $2', [
        status === 'verified',
        existing.user_id,
      ]);

      const normDriver = normalizeDriverRow(updated);
      await writeAuditLog(db, req.user.id, 'DRIVER_VERIFICATION_UPDATED', {
        driver_id: driverId,
        body_number: normDriver.body_number,
        toda_name: normDriver.toda_name,
        from: existing.verification_status,
        to: status,
      });

      broadcastSse(
        'driver_verified',
        { driver: normDriver },
        (c) => isAdminLike(c) || c.userId === existing.user_id
      );

      res.json({ driver: normDriver });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // PAGE ROUTES & STATIC FILES
  // =========================================================================
  app.get('/passenger', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'passenger.html'));
  });
  app.get('/driver', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'driver.html'));
  });
  app.get('/admin', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
  });
  app.get('/superadmin', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'superadmin.html'));
  });
  app.get('/track/:token', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'track.html'));
  });

  app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use((err, _req, res, _next) => {
    console.error('[SERVER ERROR]', err);
    res.status(err.status || 500).json({
      error: err.message || 'Internal server error.',
    });
  });

  return { app, db, close: async () => { clearInterval(heartbeatInterval); await db.close(); } };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const PORT = Number(process.env.PORT || 3000);
  const HOST = process.env.HOST || '0.0.0.0';
  createApp()
    .then(({ app }) => {
      app.listen(PORT, HOST, () => {
        console.log(`\n🚲 TuktukGo (DigosRide) running at http://localhost:${PORT}`);
        console.log(`   • Landing / Auth : http://localhost:${PORT}/`);
        console.log(`   • Superadmin Hub : http://localhost:${PORT}/superadmin`);
        console.log(`   • Admin Portal   : http://localhost:${PORT}/admin`);
        console.log(`   • Driver PWA     : http://localhost:${PORT}/driver`);
        console.log(`   • Passenger PWA  : http://localhost:${PORT}/passenger\n`);
      });
    })
    .catch((err) => {
      console.error('Failed to start TuktukGo server:', err);
      process.exit(1);
    });
}
