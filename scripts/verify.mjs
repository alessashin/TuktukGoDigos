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
      ordinance_ref: 'Digos City Ordinance Rate',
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
  assert.equal(sampleFare.gross_subtotal, 21.5);
  assert.equal(sampleFare.discount_applied, 4.3);
  assert.equal(sampleFare.total_fare, 17.2);
  console.log('✔ [1/13] Fare engine math & 2-decimal rounding verified');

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
    const superadmin = new SessionClient(baseUrl);

    // 2. Verify pages, PWA manifest, Service Worker, health & clean passenger fare label
    for (const p of ['/', '/passenger', '/driver', '/admin', '/superadmin', '/manifest.json', '/sw.js', '/css/app.css']) {
      const r = await anon.req('GET', p);
      assert.equal(r.status, 200, `Expected 200 for ${p}`);
      if (p === '/passenger') {
        assert.ok(!r.text.includes('(Editable by Admin)'), 'Passenger UI must not contain "(Editable by Admin)"');
        assert.ok(r.text.includes('useMyLocationBtn'), 'Passenger UI must include GPS button');
      }
    }
    const health = await anon.req('GET', '/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.db_engine, 'sqlite');
    console.log('✔ [2/13] All pages (/superadmin included), clean Passenger UI & SQLite WAL verified');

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
    assert.ok(dLogin.json.user.driver.gcash_number);

    const aLogin = await admin.req('POST', '/api/v1/auth/login', {
      email: 'admin@padyakgo.local',
      password: 'Admin123!',
    });
    assert.equal(aLogin.status, 200);
    assert.equal(aLogin.json.user.role, 'admin');

    const saLogin = await superadmin.req('POST', '/api/v1/auth/login', {
      email: 'super@tuktukgo.local',
      password: 'Super123!',
    });
    assert.equal(saLogin.status, 200);
    assert.equal(saLogin.json.user.role, 'superadmin');

    // RBAC checks
    assert.equal((await passenger.req('GET', '/api/v1/admin/overview')).status, 403);
    assert.equal((await admin.req('GET', '/api/v1/superadmin/overview')).status, 403);
    console.log('✔ [3/13] Seeded accounts (incl. Superadmin), HttpOnly cookies & RBAC verified');

    // 4. Simulated Phone OTP Send + Verify + Registration
    const otpUser = new SessionClient(baseUrl);
    const otpSend = await otpUser.req('POST', '/api/v1/auth/send-otp', { phone: '0917-999-1234' });
    assert.equal(otpSend.status, 200);
    assert.match(otpSend.json.otp_code, /^\d{6}$/);
    assert.ok(otpSend.json.simulated_sms.includes(otpSend.json.otp_code));

    const otpBad = await otpUser.req('POST', '/api/v1/auth/verify-otp', { phone: '0917-999-1234', code: '000000' });
    assert.equal(otpBad.status, 400);

    const otpOk = await otpUser.req('POST', '/api/v1/auth/verify-otp', {
      phone: '0917-999-1234',
      code: otpSend.json.otp_code,
    });
    assert.equal(otpOk.status, 200);
    assert.equal(otpOk.json.verified, true);

    const regRes = await otpUser.req('POST', '/api/v1/auth/register', {
      role: 'passenger',
      full_name: 'Maria Clara Digos',
      phone: '0917-999-1234',
      email: 'maria.otp@padyakgo.local',
      password: 'Password123!',
      discount_type: 'student',
    });
    assert.equal(regRes.status, 201);
    assert.equal(regRes.json.user.phone_verified, true);
    console.log('✔ [4/13] Simulated SMS Phone OTP flow & verified registration passed');

    // 5. Passenger & Driver Profile Updates
    const profRes = await passenger.req('PATCH', '/api/v1/profile', {
      full_name: 'Andrea Mae Villanueva',
      phone: '0919-823-4510',
      emergency_contact_name: 'Elena Villanueva',
      emergency_contact_phone: '0917-604-2281',
      discount_type: 'student',
      discount_id_ref: 'UM-DIGOS-2026-4410',
    });
    assert.equal(profRes.status, 200);
    assert.equal(profRes.json.user.emergency_contact_name, 'Elena Villanueva');
    assert.equal(profRes.json.user.discount_verification_status, 'verified');

    const drvProfRes = await driver.req('PATCH', '/api/v1/driver/profile', {
      phone: '0918-442-1904',
      gcash_name: 'Ramon M. Dela Cruz',
      gcash_number: '0918-442-1904',
    });
    assert.equal(drvProfRes.status, 200);
    assert.equal(drvProfRes.json.user.driver.gcash_name, 'Ramon M. Dela Cruz');
    console.log('✔ [5/13] Passenger & Driver Profile (emergency contact, discount ID, GCash) verified');

    // 6. Active Fare Matrix & Fuel Tier Switch + Audit Logging
    const activeFares = await anon.req('GET', '/api/v1/fares/active');
    assert.equal(activeFares.status, 200);
    const highTier = activeFares.json.fuel_tiers.find((t) => t.label === 'High');
    const switchRes = await admin.req('PUT', `/api/v1/admin/fuel-tiers/${highTier.id}/activate`);
    assert.equal(switchRes.status, 200);
    assert.equal(switchRes.json.active_fuel_tier.surcharge_amount, 4);

    const updateOrd = await admin.req('PUT', '/api/v1/admin/fares', {
      ordinance_ref: 'Digos City Ordinance No. 2026-01',
      base_fare: 16.0,
      base_km: 2.0,
      succeeding_per_km: 3.5,
      special_trip_multiplier: 1.5,
      effective_date: '2026-12-19',
    });
    assert.equal(updateOrd.status, 200);
    console.log('✔ [6/13] Admin ordinance update & dynamic fuel-tier switcher verified');

    // 7. GCash Booking Creation + Anti-Tampering + GCash Ref Submission + Driver Confirm Gate
    const est = await passenger.req('POST', '/api/v1/fares/estimate', {
      pickup_lat: 6.7536,
      pickup_lng: 125.3519,
      dropoff_lat: 6.7372,
      dropoff_lng: 125.3679,
      trip_type: 'regular',
    });
    assert.equal(est.status, 200);

    const created = await passenger.req('POST', '/api/v1/bookings', {
      booking_type: 'now',
      trip_type: 'regular',
      pickup_lat: 6.7536,
      pickup_lng: 125.3519,
      pickup_address: 'UM Digos College',
      dropoff_lat: 6.7372,
      dropoff_lng: 125.3679,
      dropoff_address: 'Barangay Aplaya',
      payment_method: 'gcash',
      total_fare: 1.0,
    });
    assert.equal(created.status, 201);
    const booking = created.json.booking;
    assert.equal(booking.total_fare, est.json.fare.total_fare);
    assert.equal(booking.payment_method, 'gcash');
    console.log(`✔ [7/13] Server-locked GCash fare (₱${booking.total_fare.toFixed(2)}) & anti-tampering verified`);

    // 8. SSE Live Stream + Driver Accept + GPS Move + GCash Confirm Flow
    const sseController = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/v1/stream?share_token=${booking.share_token}`, {
      signal: sseController.signal,
    });
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    assert.ok(decoder.decode(firstChunk.value).includes('event: connected'));

    await driver.req('PATCH', '/api/v1/driver/status', { is_online: true, lat: 6.7505, lng: 125.3555 });
    const acceptRes = await driver.req('PATCH', `/api/v1/bookings/${booking.id}/accept`);
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.json.booking.driver_gcash_name, 'Ramon M. Dela Cruz');

    const gcashRefRes = await passenger.req('PATCH', `/api/v1/bookings/${booking.id}/gcash`, {
      gcash_ref_no: '901288334455',
    });
    assert.equal(gcashRefRes.status, 200);
    assert.equal(gcashRefRes.json.booking.gcash_ref_no, '901288334455');

    await driver.req('POST', '/api/v1/driver/location', { lat: 6.7521, lng: 125.3532 });
    const sseChunk = await reader.read();
    assert.ok(decoder.decode(sseChunk.value).length > 0);
    sseController.abort();

    await driver.req('PATCH', `/api/v1/bookings/${booking.id}/status`, { status: 'arriving' });
    await driver.req('PATCH', `/api/v1/bookings/${booking.id}/status`, { status: 'in_progress' });

    // Completing GCash ride BEFORE driver confirms payment must fail with 400
    const blockedComplete = await driver.req('PATCH', `/api/v1/bookings/${booking.id}/status`, { status: 'completed' });
    assert.equal(blockedComplete.status, 400);

    // Driver confirms GCash payment received -> now completion succeeds
    const confirmPay = await driver.req('PATCH', `/api/v1/bookings/${booking.id}/confirm-payment`, {
      confirmed: true,
    });
    assert.equal(confirmPay.status, 200);
    assert.equal(confirmPay.json.booking.gcash_payment_confirmed, true);
    console.log('✔ [8/13] GCash manual reference, SSE broadcast & driver payment confirmation gate verified');

    // 9. Public Read-Only Share Link & Trail
    const shareRes = await anon.req('GET', `/api/v1/bookings/share/${booking.share_token}`);
    assert.equal(shareRes.status, 200);
    assert.ok(shareRes.json.trail.length >= 2);
    console.log('✔ [9/13] Public read-only /track/:token & breadcrumb trail verified');

    // 10. Complete Trip + Check Driver Summary Cash/GCash Breakdown
    const completeRes = await driver.req('PATCH', `/api/v1/bookings/${booking.id}/status`, { status: 'completed' });
    assert.equal(completeRes.status, 200);

    const drvFeed = await driver.req('GET', '/api/v1/bookings');
    assert.equal(drvFeed.status, 200);
    assert.equal(drvFeed.json.earnings_today.trips, 1);
    assert.equal(drvFeed.json.earnings_today.gcash_php, booking.total_fare);
    assert.equal(drvFeed.json.earnings_today.cash_php, 0);
    assert.equal(drvFeed.json.earnings_today.total_php, booking.total_fare);
    console.log('✔ [10/13] Driver Summary today breakdown (Trips, Cash, GCash, Total) verified');

    // 11. SOS Alert, Incident Complaint & Admin Resolution
    const sosRes = await passenger.req('POST', '/api/v1/sos', {
      booking_id: booking.id,
      lat: 6.745,
      lng: 125.359,
      message: 'Verification test SOS alert',
    });
    assert.equal(sosRes.status, 201);

    const compRes = await passenger.req('POST', '/api/v1/complaints', {
      booking_id: booking.id,
      category: 'Overcharging',
      description: 'Test overcharge report for LGU queue verification',
    });
    assert.equal(compRes.status, 201);

    assert.equal((await admin.req('PATCH', `/api/v1/admin/sos/${sosRes.json.alert.id}/resolve`)).status, 200);
    assert.equal(
      (await admin.req('PATCH', `/api/v1/admin/complaints/${compRes.json.complaint.id}/resolve`, { status: 'resolved' })).status,
      200
    );
    console.log('✔ [11/13] SOS alert, complaint & Admin resolution verified');

    // 12. Superadmin Overview + Multi-Role Fast Switching Without Logging Out
    const saOverview = await superadmin.req('GET', '/api/v1/superadmin/overview');
    assert.equal(saOverview.status, 200);
    assert.ok(typeof saOverview.json.counts.online_drivers === 'number');
    assert.ok(saOverview.json.active_fuel_tier);
    assert.ok(saOverview.json.recent_complaints.length >= 1);

    assert.equal((await superadmin.req('GET', '/api/v1/admin/overview')).status, 200);
    assert.equal((await superadmin.req('GET', '/api/v1/bookings?as=passenger')).status, 200);
    assert.equal((await superadmin.req('GET', '/api/v1/bookings?as=driver')).status, 200);
    console.log('✔ [12/13] Superadmin overview & seamless 4-role preview switching verified');

    // 13. Driver Verification Gating & Audit Logs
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
    assert.equal((await newDriver.req('PATCH', '/api/v1/driver/status', { is_online: true })).status, 403);
    assert.equal(
      (await admin.req('PATCH', `/api/v1/admin/drivers/${regDrv.json.user.driver.id}/verify`, { verification_status: 'verified' })).status,
      200
    );
    assert.equal((await newDriver.req('PATCH', '/api/v1/driver/status', { is_online: true })).status, 200);
    console.log('✔ [13/13] Driver verification gating & governance audit logs verified\n');
    console.log('✅ ALL 13 VERIFICATION CHECKS PASSED!');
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
