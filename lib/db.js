import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { hashPassword } from './auth.js';

const { Pool } = pg;

function translatePgToSqlite(sql, params = []) {
  const expanded = [];
  const translated = sql.replace(/\$(\d+)/g, (_match, idxStr) => {
    const idx = Number(idxStr) - 1;
    let val = idx >= 0 && idx < params.length ? params[idx] : null;
    if (typeof val === 'boolean') val = val ? 1 : 0;
    else if (val === undefined) val = null;
    expanded.push(val);
    return '?';
  });
  return { sql: translated, params: expanded };
}

class SqliteAdapter {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.engine = 'sqlite';
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  async query(sql, params = []) {
    const { sql: q, params: p } = translatePgToSqlite(sql, params);
    const stmt = this.db.prepare(q);
    const trimmed = q.trim().toUpperCase();
    const returnsRows =
      trimmed.startsWith('SELECT') ||
      trimmed.startsWith('WITH') ||
      trimmed.startsWith('PRAGMA') ||
      /\bRETURNING\b/i.test(q);
    if (returnsRows) {
      const rows = stmt.all(...p).map((row) => ({ ...row }));
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...p);
    return {
      rows: [],
      rowCount: Number(info.changes || 0),
      lastInsertRowid: Number(info.lastInsertRowid || 0),
    };
  }

  async queryOne(sql, params = []) {
    const res = await this.query(sql, params);
    return res.rows[0] || null;
  }

  async exec(sql) {
    this.db.exec(sql);
  }

  async close() {
    this.db.close();
  }
}

class PostgresAdapter {
  constructor(pool) {
    this.engine = 'postgres';
    this.pool = pool;
  }

  async query(sql, params = []) {
    const res = await this.pool.query(sql, params);
    return { rows: res.rows, rowCount: res.rowCount };
  }

  async queryOne(sql, params = []) {
    const res = await this.pool.query(sql, params);
    return res.rows[0] || null;
  }

  async exec(sql) {
    await this.pool.query(sql);
  }

  async close() {
    await this.pool.end();
  }
}

const POSTGRES_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('passenger', 'driver', 'admin', 'superadmin')),
  discount_type TEXT NOT NULL DEFAULT 'none' CHECK (discount_type IN ('none', 'student', 'senior', 'pwd')),
  discount_id_ref TEXT,
  discount_verification_status TEXT NOT NULL DEFAULT 'verified',
  emergency_contact_name TEXT,
  emergency_contact_phone TEXT,
  phone_verified BOOLEAN NOT NULL DEFAULT TRUE,
  is_verified BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS drivers (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  toda_name TEXT NOT NULL,
  body_number TEXT NOT NULL UNIQUE,
  plate_number TEXT NOT NULL,
  mtop_number TEXT NOT NULL UNIQUE,
  gcash_name TEXT,
  gcash_number TEXT,
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending', 'verified', 'rejected', 'suspended')),
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  current_lat DOUBLE PRECISION,
  current_lng DOUBLE PRECISION,
  last_ping_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fare_matrices (
  id SERIAL PRIMARY KEY,
  ordinance_ref TEXT NOT NULL,
  base_fare DOUBLE PRECISION NOT NULL,
  base_km DOUBLE PRECISION NOT NULL,
  succeeding_per_km DOUBLE PRECISION NOT NULL,
  special_trip_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.5,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  effective_date TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fuel_tiers (
  id SERIAL PRIMARY KEY,
  label TEXT NOT NULL UNIQUE,
  min_gas_price DOUBLE PRECISION NOT NULL,
  max_gas_price DOUBLE PRECISION NOT NULL,
  surcharge_amount DOUBLE PRECISION NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  passenger_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
  booking_type TEXT NOT NULL DEFAULT 'now' CHECK (booking_type IN ('now', 'scheduled')),
  scheduled_at TEXT,
  trip_type TEXT NOT NULL DEFAULT 'regular' CHECK (trip_type IN ('regular', 'special')),
  pickup_lat DOUBLE PRECISION NOT NULL,
  pickup_lng DOUBLE PRECISION NOT NULL,
  pickup_address TEXT NOT NULL,
  dropoff_lat DOUBLE PRECISION NOT NULL,
  dropoff_lng DOUBLE PRECISION NOT NULL,
  dropoff_address TEXT NOT NULL,
  distance_km DOUBLE PRECISION NOT NULL,
  eta_minutes INTEGER NOT NULL,
  base_fare_applied DOUBLE PRECISION NOT NULL,
  distance_fare_applied DOUBLE PRECISION NOT NULL DEFAULT 0,
  fuel_surcharge_applied DOUBLE PRECISION NOT NULL DEFAULT 0,
  discount_applied DOUBLE PRECISION NOT NULL DEFAULT 0,
  total_fare DOUBLE PRECISION NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'cash' CHECK (payment_method IN ('cash', 'gcash')),
  gcash_ref_no TEXT,
  gcash_payment_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  gcash_confirmed_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'accepted', 'arriving', 'in_progress', 'completed', 'cancelled')),
  share_token TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS trip_locations (
  id SERIAL PRIMARY KEY,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sos_alerts (
  id SERIAL PRIMARY KEY,
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  triggered_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
  resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS incidents_complaints (
  id SERIAL PRIMARY KEY,
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'resolved', 'dismissed')),
  resolution_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS system_audit_logs (
  id SERIAL PRIMARY KEY,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS phone_otps (
  id SERIAL PRIMARY KEY,
  phone TEXT NOT NULL,
  code TEXT NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bookings_passenger ON bookings(passenger_id);
CREATE INDEX IF NOT EXISTS idx_bookings_driver ON bookings(driver_id);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
CREATE INDEX IF NOT EXISTS idx_trip_locations_booking ON trip_locations(booking_id);
CREATE INDEX IF NOT EXISTS idx_sos_alerts_status ON sos_alerts(status);
CREATE INDEX IF NOT EXISTS idx_phone_otps_phone ON phone_otps(phone);
`;

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('passenger', 'driver', 'admin', 'superadmin')),
  discount_type TEXT NOT NULL DEFAULT 'none' CHECK (discount_type IN ('none', 'student', 'senior', 'pwd')),
  discount_id_ref TEXT,
  discount_verification_status TEXT NOT NULL DEFAULT 'verified',
  emergency_contact_name TEXT,
  emergency_contact_phone TEXT,
  phone_verified INTEGER NOT NULL DEFAULT 1,
  is_verified INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS drivers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  toda_name TEXT NOT NULL,
  body_number TEXT NOT NULL UNIQUE,
  plate_number TEXT NOT NULL,
  mtop_number TEXT NOT NULL UNIQUE,
  gcash_name TEXT,
  gcash_number TEXT,
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending', 'verified', 'rejected', 'suspended')),
  is_online INTEGER NOT NULL DEFAULT 0,
  current_lat REAL,
  current_lng REAL,
  last_ping_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS fare_matrices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ordinance_ref TEXT NOT NULL,
  base_fare REAL NOT NULL,
  base_km REAL NOT NULL,
  succeeding_per_km REAL NOT NULL,
  special_trip_multiplier REAL NOT NULL DEFAULT 1.5,
  is_active INTEGER NOT NULL DEFAULT 0,
  effective_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS fuel_tiers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL UNIQUE,
  min_gas_price REAL NOT NULL,
  max_gas_price REAL NOT NULL,
  surcharge_amount REAL NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  passenger_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
  booking_type TEXT NOT NULL DEFAULT 'now' CHECK (booking_type IN ('now', 'scheduled')),
  scheduled_at TEXT,
  trip_type TEXT NOT NULL DEFAULT 'regular' CHECK (trip_type IN ('regular', 'special')),
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  pickup_address TEXT NOT NULL,
  dropoff_lat REAL NOT NULL,
  dropoff_lng REAL NOT NULL,
  dropoff_address TEXT NOT NULL,
  distance_km REAL NOT NULL,
  eta_minutes INTEGER NOT NULL,
  base_fare_applied REAL NOT NULL,
  distance_fare_applied REAL NOT NULL DEFAULT 0,
  fuel_surcharge_applied REAL NOT NULL DEFAULT 0,
  discount_applied REAL NOT NULL DEFAULT 0,
  total_fare REAL NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'cash' CHECK (payment_method IN ('cash', 'gcash')),
  gcash_ref_no TEXT,
  gcash_payment_confirmed INTEGER NOT NULL DEFAULT 0,
  gcash_confirmed_at TEXT,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'accepted', 'arriving', 'in_progress', 'completed', 'cancelled')),
  share_token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS trip_locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS sos_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  triggered_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
  resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS incidents_complaints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'resolved', 'dismissed')),
  resolution_notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS system_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS phone_otps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  code TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_bookings_passenger ON bookings(passenger_id);
CREATE INDEX IF NOT EXISTS idx_bookings_driver ON bookings(driver_id);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
CREATE INDEX IF NOT EXISTS idx_trip_locations_booking ON trip_locations(booking_id);
CREATE INDEX IF NOT EXISTS idx_sos_alerts_status ON sos_alerts(status);
CREATE INDEX IF NOT EXISTS idx_phone_otps_phone ON phone_otps(phone);
`;

async function runMigrations(db) {
  if (db.engine === 'sqlite') {
    // 1. Ensure users table supports 'superadmin' role and new profile columns
    const tbl = await db.queryOne(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'"
    );
    if (tbl?.sql && !tbl.sql.includes("'superadmin'")) {
      await db.exec(`
        PRAGMA foreign_keys = OFF;
        BEGIN TRANSACTION;
        CREATE TABLE users_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          full_name TEXT NOT NULL,
          phone TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('passenger', 'driver', 'admin', 'superadmin')),
          discount_type TEXT NOT NULL DEFAULT 'none' CHECK (discount_type IN ('none', 'student', 'senior', 'pwd')),
          discount_id_ref TEXT,
          discount_verification_status TEXT NOT NULL DEFAULT 'verified',
          emergency_contact_name TEXT,
          emergency_contact_phone TEXT,
          phone_verified INTEGER NOT NULL DEFAULT 1,
          is_verified INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        INSERT INTO users_new (id, full_name, phone, email, password_hash, role, discount_type, is_verified, created_at)
        SELECT id, full_name, phone, email, password_hash, role, discount_type, is_verified, created_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
        COMMIT;
        PRAGMA foreign_keys = ON;
      `);
    }

    const addColIfMissing = async (table, col, def) => {
      const info = await db.query(`PRAGMA table_info(${table})`);
      if (!info.rows.some((r) => r.name === col)) {
        await db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
      }
    };

    await addColIfMissing('users', 'discount_id_ref', 'TEXT');
    await addColIfMissing('users', 'discount_verification_status', "TEXT NOT NULL DEFAULT 'verified'");
    await addColIfMissing('users', 'emergency_contact_name', 'TEXT');
    await addColIfMissing('users', 'emergency_contact_phone', 'TEXT');
    await addColIfMissing('users', 'phone_verified', 'INTEGER NOT NULL DEFAULT 1');

    await addColIfMissing('drivers', 'gcash_name', 'TEXT');
    await addColIfMissing('drivers', 'gcash_number', 'TEXT');

    await addColIfMissing('bookings', 'gcash_payment_confirmed', 'INTEGER NOT NULL DEFAULT 0');
    await addColIfMissing('bookings', 'gcash_confirmed_at', 'TEXT');
  } else {
    // Postgres idempotent migrations
    await db.exec(`
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
      ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('passenger', 'driver', 'admin', 'superadmin'));
      ALTER TABLE users ADD COLUMN IF NOT EXISTS discount_id_ref TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS discount_verification_status TEXT NOT NULL DEFAULT 'verified';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS emergency_contact_name TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS emergency_contact_phone TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE drivers ADD COLUMN IF NOT EXISTS gcash_name TEXT;
      ALTER TABLE drivers ADD COLUMN IF NOT EXISTS gcash_number TEXT;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS gcash_payment_confirmed BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS gcash_confirmed_at TIMESTAMPTZ;
    `);
  }
}

async function seedDatabase(db) {
  // 1. Seed default Admin
  const adminExisting = await db.queryOne('SELECT id FROM users WHERE email = $1', [
    'admin@padyakgo.local',
  ]);
  let adminId = adminExisting?.id;
  if (!adminId) {
    const inserted = await db.queryOne(
      `INSERT INTO users (full_name, phone, email, password_hash, role, discount_type, is_verified, phone_verified)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        'Digos LGU Transport Admin',
        '0917-550-0100',
        'admin@padyakgo.local',
        hashPassword('Admin123!'),
        'admin',
        'none',
        true,
        true,
      ]
    );
    adminId = inserted.id;
  }

  // 2. Seed Superadmin account (with demo driver profile so fast switcher works across all 4 portals)
  const superExisting = await db.queryOne('SELECT id FROM users WHERE email = $1', [
    'super@tuktukgo.local',
  ]);
  let superId = superExisting?.id;
  if (!superId) {
    const inserted = await db.queryOne(
      `INSERT INTO users (full_name, phone, email, password_hash, role, discount_type, discount_id_ref, discount_verification_status, emergency_contact_name, emergency_contact_phone, is_verified, phone_verified)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [
        'TuktukGo Superadmin',
        '0917-550-0001',
        'super@tuktukgo.local',
        hashPassword('Super123!'),
        'superadmin',
        'none',
        null,
        'none',
        'Digos CDRRMO Dispatch',
        '0917-708-9110',
        true,
        true,
      ]
    );
    superId = inserted.id;
  }

  const superDriverExisting = await db.queryOne('SELECT id FROM drivers WHERE user_id = $1', [superId]);
  if (!superDriverExisting) {
    await db.query(
      `INSERT INTO drivers (user_id, toda_name, body_number, plate_number, mtop_number, gcash_name, gcash_number, verification_status, is_online, current_lat, current_lng, last_ping_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        superId,
        'Digos City LGU Demo TODA',
        'DG-001',
        'MC-0001',
        'MTOP-2026-001',
        'TuktukGo Demo Driver',
        '0917-550-0001',
        'verified',
        false,
        6.7495,
        125.3572,
        new Date().toISOString(),
      ]
    );
  }

  // 3. Seed Primary Verified Driver
  const driverUserExisting = await db.queryOne('SELECT id FROM users WHERE email = $1', [
    'driver@padyakgo.local',
  ]);
  if (!driverUserExisting) {
    const drvUser = await db.queryOne(
      `INSERT INTO users (full_name, phone, email, password_hash, role, discount_type, is_verified, phone_verified)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        'Ramon "Monching" Dela Cruz',
        '0918-442-1904',
        'driver@padyakgo.local',
        hashPassword('Driver123!'),
        'driver',
        'none',
        true,
        true,
      ]
    );
    await db.query(
      `INSERT INTO drivers (user_id, toda_name, body_number, plate_number, mtop_number, gcash_name, gcash_number, verification_status, is_online, current_lat, current_lng, last_ping_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        drvUser.id,
        'UM-Digos Market TODA',
        'DG-104',
        'MC-4821',
        'MTOP-2026-088',
        'Ramon Dela Cruz',
        '0918-442-1904',
        'verified',
        true,
        6.7495,
        125.3572,
        new Date().toISOString(),
      ]
    );
  } else {
    // Ensure seeded driver has default GCash details if upgraded from older DB
    await db.query(
      `UPDATE drivers SET gcash_name = COALESCE(gcash_name, $1), gcash_number = COALESCE(gcash_number, $2) WHERE user_id = $3`,
      ['Ramon Dela Cruz', '0918-442-1904', driverUserExisting.id]
    );
  }

  // 4. Secondary Pending Driver for Admin Verification Demo
  const pendingDriverExisting = await db.queryOne('SELECT id FROM users WHERE email = $1', [
    'pending.driver@padyakgo.local',
  ]);
  if (!pendingDriverExisting) {
    const pDrvUser = await db.queryOne(
      `INSERT INTO users (full_name, phone, email, password_hash, role, discount_type, is_verified, phone_verified)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        'Junel B. Macapagal',
        '0927-318-8821',
        'pending.driver@padyakgo.local',
        hashPassword('Driver123!'),
        'driver',
        'none',
        false,
        true,
      ]
    );
    await db.query(
      `INSERT INTO drivers (user_id, toda_name, body_number, plate_number, mtop_number, gcash_name, gcash_number, verification_status, is_online, current_lat, current_lng)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        pDrvUser.id,
        'Digos Public Market TODA',
        'DG-219',
        'MC-7742',
        'MTOP-2026-142',
        'Junel Macapagal',
        '0927-318-8821',
        'pending',
        false,
        6.7478,
        125.3545,
      ]
    );
  }

  // 5. Seed Default Passenger (Student 20% discount)
  const passengerExisting = await db.queryOne('SELECT id FROM users WHERE email = $1', [
    'passenger@padyakgo.local',
  ]);
  if (!passengerExisting) {
    await db.query(
      `INSERT INTO users (full_name, phone, email, password_hash, role, discount_type, discount_id_ref, discount_verification_status, emergency_contact_name, emergency_contact_phone, is_verified, phone_verified)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        'Andrea Mae Villanueva',
        '0919-823-4510',
        'passenger@padyakgo.local',
        hashPassword('Pass123!'),
        'passenger',
        'student',
        'UM-DIGOS-2026-4410',
        'verified',
        'Elena Villanueva (Mother)',
        '0917-604-2281',
        true,
        true,
      ]
    );
  } else {
    await db.query(
      `UPDATE users
       SET emergency_contact_name = COALESCE(emergency_contact_name, $1),
           emergency_contact_phone = COALESCE(emergency_contact_phone, $2),
           discount_id_ref = COALESCE(discount_id_ref, $3)
       WHERE id = $4`,
      ['Elena Villanueva (Mother)', '0917-604-2281', 'UM-DIGOS-2026-4410', passengerExisting.id]
    );
  }

  // 6. Seed Default Active Fare Matrix
  const matrixCount = await db.queryOne('SELECT COUNT(*) AS count FROM fare_matrices');
  if (Number(matrixCount?.count || 0) === 0) {
    await db.query(
      `INSERT INTO fare_matrices (ordinance_ref, base_fare, base_km, succeeding_per_km, special_trip_multiplier, is_active, effective_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        'Digos City Ordinance Rate',
        15.0,
        2.0,
        3.0,
        1.5,
        true,
        new Date().toISOString().slice(0, 10),
      ]
    );
  }

  // 7. Seed Fuel Tiers
  const tierCount = await db.queryOne('SELECT COUNT(*) AS count FROM fuel_tiers');
  if (Number(tierCount?.count || 0) === 0) {
    const tiers = [
      ['Normal', 0.0, 59.99, 0.0, true],
      ['Moderate', 60.0, 70.0, 2.0, false],
      ['High', 70.01, 999.99, 4.0, false],
    ];
    for (const t of tiers) {
      await db.query(
        `INSERT INTO fuel_tiers (label, min_gas_price, max_gas_price, surcharge_amount, is_active)
         VALUES ($1, $2, $3, $4, $5)`,
        t
      );
    }
  }

  // 8. Initial Audit Log Entry
  const logCount = await db.queryOne('SELECT COUNT(*) AS count FROM system_audit_logs');
  if (Number(logCount?.count || 0) === 0) {
    await db.query(
      `INSERT INTO system_audit_logs (actor_id, action, details_json)
       VALUES ($1, $2, $3)`,
      [
        adminId || null,
        'SYSTEM_INITIALIZED',
        JSON.stringify({
          platform: 'TuktukGo (DigosRide)',
          city: 'Digos City, Davao del Sur',
          engine: db.engine,
        }),
      ]
    );
  }
}

export async function initDatabase() {
  let adapter = null;

  if (process.env.DATABASE_URL) {
    try {
      const isLocalPg =
        process.env.DATABASE_URL.includes('localhost') ||
        process.env.DATABASE_URL.includes('127.0.0.1');
      const pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl:
          process.env.DATABASE_SSL === 'false' || isLocalPg
            ? false
            : { rejectUnauthorized: false },
        connectionTimeoutMillis: 4000,
      });
      await pool.query('SELECT 1');
      adapter = new PostgresAdapter(pool);
      console.log('[DB] Connected to PostgreSQL (DATABASE_URL)');
    } catch (err) {
      console.warn(
        `[DB] PostgreSQL unavailable (${err.message}). Falling back to local node:sqlite (WAL).`
      );
    }
  }

  if (!adapter) {
    const sqlitePath =
      process.env.SQLITE_PATH ||
      path.resolve(process.cwd(), 'data', 'tuktukgo.sqlite');
    adapter = new SqliteAdapter(sqlitePath);
    console.log(`[DB] Using local node:sqlite WAL database at ${sqlitePath}`);
  }

  await adapter.exec(adapter.engine === 'postgres' ? POSTGRES_SCHEMA : SQLITE_SCHEMA);
  await runMigrations(adapter);
  await seedDatabase(adapter);
  return adapter;
}

export async function writeAuditLog(db, actorId, action, details = {}) {
  await db.query(
    `INSERT INTO system_audit_logs (actor_id, action, details_json)
     VALUES ($1, $2, $3)`,
    [actorId || null, action, JSON.stringify(details)]
  );
}
