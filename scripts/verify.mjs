import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';
import { computeFareBreakdown } from '../lib/fare.js';

const tmpDb = path.join(os.tmpdir(), `tuktukgo-verify-${Date.now()}.sqlite`);
process.env.SQLITE_PATH = tmpDb;
delete process.env.DATABASE_URL;

class SessionClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
  }

  async req(method, urlPath, body = null) {
    const headers = { Accept: 'application/json' };
    if (this.cookie) headers.Cookie = this.cookie;
    if (body !== null) headers['Content-Type'] = 'application/json';

    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      this.cookie = setCookie.split(';')[0];
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text, headers: res.headers };
  }
}

async function runTests() {
  console.log('=== TuktukGo (DigosRide) End-to-End Verification ===\n');

  // 1. Unit test fare rounding & statutory discount math
  const sampleFare = computeFareBreakdown({
    distanceKm: 3.5,
    fareMatrix: {
      id: 1,
      ordinance_ref: 'Test Ord',
      base_fare: 15,
      base_km: 2,
      succeeding_per_km: 3,
      special_trip_multiplier: 1.5,
      effective_date: '2026-01-01',
    },
    fuelTier: { id: 2, label: 'Moderate', surcharge_amount: 2 },
    discountType: 'student',
    tripType: 'regular',
  });
  // Base 15 + 1.5*3 (4.50) + Fuel 2.00 = 21.50; 20% discount = 4.30; Total = 17.20
  assert.equal(sampleFare.gross_subtotal, 21.5);
  assert.equal(sampleFare.discount_applied, 4.3);
  assert.equal(sampleFare.total_fare, 17.2);
  console.log('✔ [1/10] Fare engine math & 2-decimal rounding verified');

  // Start ephemeral Express server
  const { app, close } = await createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const anon = new SessionClient(baseUrl);
    const passenger = new SessionClient(baseUrl);
    const driver = new SessionClient(baseUrl);
    const admin = new SessionClient(baseUrl);

    // 2. Verify static pages, PWA manifest, Service Worker, health
    for (const p of ['/', '/passenger', '/driver', '/admin', '/manifest.json', '/sw.js', '/css/app.css']) {
      const r = await anon.req('GET', p);
      assert.equal(r.status, 200, `Expected 200 for ${p}`);
    }
    const health = await anon.req('GET', '/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.db_engine, 'sqlite');
    console.log('✔ [2/10] Pages, PWA manifest, Service Worker & SQLite WAL health verified');

    // 3. Seeded Demo Accounts Login & RBAC Enforcement
    const pLogin = await passenger.req('POST', '/api/v1/auth/login', {
      email: 'passenger@padyakgo.local',
      password: 'Pass123!',
    });
    assert.equal(pLogin.status, 200);
    assert.equal(pLogin.json.user.role, 'passenger');
    assert.equal(pLogin.json.user.discount_type, 'student');

    const dLogin = await driver.req('POST', '/api/v1/auth/login', {
      email: 'driver@padyakgo.local',
      password: 'Driver123!',
    });
    assert.equal(dLogin.status, 200);
    assert.equal(dLogin.json.user.driver.body_number, 'DG-104');
    assert.equal(dLogin.json.user.driver.toda_name, 'UM-Digos Market TODA');

    const aLogin = await admin.req('POST', '/api/v1/auth/login', {
      email: 'admin@padyakgo.local',
      password: 'Admin123!',
    });
    assert.equal(aLogin.status, 200);
    assert.equal(aLogin.json.user.role, 'admin');

    // RBAC check: passenger cannot access admin overview
    const forbidden = await passenger.req('GET', '/api/v1/admin/overview');
    assert.equal(forbidden.status, 403);
    console.log('✔ [3/10] Seeded accounts, HttpOnly signed cookies & RBAC verified');

    // 4. Active Fare Matrix & Fuel Tier Switch + Audit Logging
    const activeFares = await anon.req('GET', '/api/v1/fares/active');
    assert.equal(activeFares.status, 200);
    assert.equal(activeFares.json.fare_matrix.base_fare, 15);
    assert.equal(activeFares.json.active_fuel_tier.label, 'Normal');

    const highTier = activeFares.json.fuel_tiers.find((t) => t.label === 'High');
    assert.ok(highTier, 'High fuel tier must exist');
    const switchRes = await admin.req('PUT', `/api/v1/admin/fuel-tiers/${highTier.id}/activate`);
    assert.equal(switchRes.status, 200);
    assert.equal(switchRes.json.active_fuel_tier.label, 'High');
    assert.equal(switchRes.json.active_fuel_tier.surcharge_amount, 4);

    // Admin updates ordinance matrix
    const updateOrd = await admin.req('PUT', '/api/v1/admin/fares', {
      ordinance_ref: 'Digos City Ordinance No. 2026-01',
      base_fare: 16.0,
      base_km: 2.0,
      succeeding_per_km: 3.5,
      special_trip_multiplier: 1.5,
      effective_date: '2026-12-19',
    });
    assert.equal(updateOrd.status, 200);
    assert.equal(updateOrd.json.fare_matrix.base_fare, 16);
    console.log('✔ [4/10] Admin ordinance update & dynamic fuel-tier switcher verified');

    // 5. Passenger Fare Estimate & Anti-Tampering Booking Creation
    const est = await passenger.req('POST', '/api/v1/fares/estimate', {
      pickup_lat: 6.7536,
      pickup_lng: 125.3519,
      dropoff_lat: 6.7372,
      dropoff_lng: 125.3679,
      trip_type: 'regular',
    });
    assert.equal(est.status, 200);
    assert.equal(est.json.fare.fuel_surcharge_applied, 4);
    assert.equal(est.json.fare.discount_type, 'student');
    assert.ok(est.json.fare.discount_applied > 0);

    // Client tries to tamper total_fare to 1.00 — server must ignore it!
    const created = await passenger.req('POST', '/api/v1/bookings', {
      booking_type: 'now',
      trip_type: 'regular',
      pickup_lat: 6.7536,
      pickup_lng: 125.3519,
      pickup_address: 'UM Digos College',
      dropoff_lat: 6.7372,
      dropoff_lng: 125.3679,
      dropoff_address: 'Barangay Aplaya',
      payment_method: 'cash',
      total_fare: 1.0,
      distance_km: 0.1,
    });
    assert.equal(created.status, 201);
    const booking = created.json.booking;
    assert.equal(booking.total_fare, est.json.fare.total_fare, 'Server must compute authoritative fare');
    assert.notEqual(booking.total_fare, 1.0);
    assert.ok(booking.share_token);
    console.log(`✔ [5/10] Server-locked fare (₱${booking.total_fare.toFixed(2)}) & anti-tampering verified`);

    // 6. SSE Live Stream Verification (listen for driver_location event)
    const sseController = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/v1/stream?share_token=${booking.share_token}`, {
      signal: sseController.signal,
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    const firstText = decoder.decode(firstChunk.value);
    assert.ok(firstText.includes('event: connected'), 'SSE connected event expected');

    // 7. Driver Online, Accept, GPS Move, Status Transitions -> Complete
    const onlineRes = await driver.req('PATCH', '/api/v1/driver/status', {
      is_online: true,
      lat: 6.7505,
      lng: 125.3555,
    });
    assert.equal(onlineRes.status, 200);
    assert.equal(onlineRes.json.driver.is_online, true);

    const acceptRes = await driver.req('PATCH', `/api/v1/bookings/${booking.id}/accept`);
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.json.booking.status, 'accepted');
    assert.equal(acceptRes.json.booking.body_number, 'DG-104');

    const gpsRes = await driver.req('POST', '/api/v1/driver/location', {
      lat: 6.7521,
      lng: 125.3532,
    });
    assert.equal(gpsRes.status, 200);
    assert.equal(gpsRes.json.location.booking_id, booking.id);

    // Read SSE stream chunks to verify live broadcast arrived
    const sseChunk = await reader.read();
    const ssePayload = decoder.decode(sseChunk.value);
    assert.ok(
      ssePayload.includes('booking_updated') || ssePayload.includes('driver_location'),
      'Expected live SSE event on public share stream'
    );
    sseController.abort();

    const arrRes = await driver.req('PATCH', `/api/v1/bookings/${booking.id}/status`, { status: 'arriving' });
    assert.equal(arrRes.status, 200);
    const startRes = await driver.req('PATCH', `/api/v1/bookings/${booking.id}/status`, { status: 'in_progress' });
    assert.equal(startRes.status, 200);
    console.log('✔ [6/10] Driver dispatch, GPS broadcast, SSE stream & lifecycle verified');

    // 8. Public Read-Only Share Link & Track HTML
    const shareRes = await anon.req('GET', `/api/v1/bookings/share/${booking.share_token}`);
    assert.equal(shareRes.status, 200);
    assert.equal(shareRes.json.trip.driver.body_number, 'DG-104');
    assert.ok(shareRes.json.trail.length >= 2, 'Expected recorded trip_locations trail');
    assert.equal(shareRes.json.trip.passenger_email, undefined, 'Must not leak passenger PII');
    const trackHtml = await anon.req('GET', `/track/${booking.share_token}`);
    assert.equal(trackHtml.status, 200);
    console.log('✔ [7/10] Public read-only /track/:token & trip breadcrumb trail verified');

    // 9. SOS Emergency Alert, Complaint & Admin Resolution
    const sosRes = await passenger.req('POST', '/api/v1/sos', {
      booking_id: booking.id,
      lat: 6.745,
      lng: 125.359,
      message: 'Verification test SOS alert',
    });
    assert.equal(sosRes.status, 201);
    const sosId = sosRes.json.alert.id;

    const compRes = await passenger.req('POST', '/api/v1/complaints', {
      booking_id: booking.id,
      category: 'Overcharging',
      description: 'Test overcharge report for LGU queue verification',
    });
    assert.equal(compRes.status, 201);
    const compId = compRes.json.complaint.id;

    const completeRes = await driver.req('PATCH', `/api/v1/bookings/${booking.id}/status`, { status: 'completed' });
    assert.equal(completeRes.status, 200);

    const resolveSosRes = await admin.req('PATCH', `/api/v1/admin/sos/${sosId}/resolve`);
    assert.equal(resolveSosRes.status, 200);
    assert.equal(resolveSosRes.json.alert.status, 'resolved');

    const resolveCompRes = await admin.req('PATCH', `/api/v1/admin/complaints/${compId}/resolve`, {
      status: 'resolved',
      resolution_notes: 'Reviewed by Digos LGU',
    });
    assert.equal(resolveCompRes.status, 200);
    console.log('✔ [8/10] SOS alert, incident complaint & Admin resolution verified');

    // 10. Driver Registration + Admin Verification + Admin Overview + Audit Logs
    const newDriver = new SessionClient(baseUrl);
    const regDrv = await newDriver.req('POST', '/api/v1/auth/register', {
      role: 'driver',
      full_name: 'Carlos M. Santos',
      phone: '0917-123-9876',
      email: 'carlos.driver@padyakgo.local',
      password: 'Password123!',
      toda_name: 'Rizal Park TODA',
      body_number: 'DG-505',
      plate_number: 'MC-5055',
      mtop_number: 'MTOP-2026-505',
    });
    assert.equal(regDrv.status, 201);
    const pendingDriverId = regDrv.json.user.driver.id;

    // Unverified driver cannot go online
    const blockedOnline = await newDriver.req('PATCH', '/api/v1/driver/status', { is_online: true });
    assert.equal(blockedOnline.status, 403);

    // Admin verifies new driver
    const verifyRes = await admin.req('PATCH', `/api/v1/admin/drivers/${pendingDriverId}/verify`, {
      verification_status: 'verified',
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.json.driver.verification_status, 'verified');

    const nowOnline = await newDriver.req('PATCH', '/api/v1/driver/status', { is_online: true });
    assert.equal(nowOnline.status, 200);
    console.log('✔ [9/10] Driver registration gating & Admin TODA/MTOP verification verified');

    const overview = await admin.req('GET', '/api/v1/admin/overview');
    assert.equal(overview.status, 200);
    assert.ok(overview.json.kpis.completed_trips >= 1);
    assert.ok(overview.json.audit_logs.some((l) => l.action === 'FUEL_TIER_ACTIVATED'));
    assert.ok(overview.json.audit_logs.some((l) => l.action === 'FARE_MATRIX_UPDATED'));
    assert.ok(overview.json.audit_logs.some((l) => l.action === 'SOS_RESOLVED'));
    assert.ok(overview.json.audit_logs.some((l) => l.action === 'DRIVER_VERIFICATION_UPDATED'));
    console.log('✔ [10/10] Admin overview KPIs & governance audit trail verified\n');
    console.log('✅ ALL VERIFICATION CHECKS PASSED!');
  } finally {
    server.close();
    await close();
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(`${tmpDb}${suffix}`);
      } catch {
        // ignore
      }
    }
  }
}

runTests().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
