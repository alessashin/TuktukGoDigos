import { apiRequest, connectSse } from './api.js';
import { createDigosMap, fetchOsrmPolyline, makePinIcon } from './map.js';
import { initPwaAndOfflineBanner } from './offline.js';
import {
  DIGOS_CENTER,
  escapeHtml,
  formatDateTime,
  formatPhp,
  mountSuperadminSwitcher,
  renderHotlinesHtml,
  setInlineError,
  showToast,
  statusBadge,
} from './ui.js';

let currentUser = null;
let driverProfile = null;
let activeTrip = null;
let driverPos = { lat: DIGOS_CENTER[0], lng: DIGOS_CENTER[1] };
let autoDriveTimer = null;
let currentTab = 'requests';

const map = createDigosMap('driverMap');
let driverMarker = null;
let pickupMarker = null;
let dropoffMarker = null;
let routeLine = null;

const driverSheet = document.getElementById('driverSheet');
const driverSheetTitle = document.getElementById('driverSheetTitle');
const driverSheetLabel = document.getElementById('driverSheetLabel');
const driverError = document.getElementById('driverError');
const floatingOnlineBtn = document.getElementById('floatingOnlineBtn');
const floatingOnlineLabel = document.getElementById('floatingOnlineLabel');

document.getElementById('driverHotlinesBox').innerHTML = renderHotlinesHtml();
initPwaAndOfflineBanner(document.getElementById('offlineBanner'));

// Mobile Bottom Sheet & Bottom Tab Navigation
function setSheetCollapsed(collapsed) {
  driverSheet.classList.toggle('sheet-collapsed', collapsed);
  driverSheetLabel.textContent = collapsed ? 'Expand' : 'Collapse';
}

document.getElementById('driverSheetHandle').addEventListener('click', () => {
  if (currentTab !== 'requests') {
    switchDriverTab('requests');
    return;
  }
  setSheetCollapsed(!driverSheet.classList.contains('sheet-collapsed'));
});

function switchDriverTab(tabKey) {
  currentTab = tabKey;
  document.querySelectorAll('.grab-nav-btn[data-dtab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.dtab === tabKey);
  });
  document.getElementById('dTabRequests').classList.toggle('hidden', tabKey !== 'requests');
  document.getElementById('dTabSummary').classList.toggle('hidden', tabKey !== 'summary');
  document.getElementById('dTabProfile').classList.toggle('hidden', tabKey !== 'profile');

  setSheetCollapsed(false);
  driverSheet.classList.toggle('sheet-full', tabKey !== 'requests');
  const titles = { requests: 'Ride Requests', summary: "Today's Summary", profile: 'Driver Profile' };
  driverSheetTitle.textContent = titles[tabKey] || 'Driver';
  driverSheetLabel.textContent = tabKey === 'requests' ? 'Collapse' : 'Back to Map';
  if (tabKey === 'requests') {
    setTimeout(() => map.invalidateSize(), 150);
  }
}

document.querySelectorAll('.grab-nav-btn[data-dtab]').forEach((btn) => {
  btn.addEventListener('click', () => switchDriverTab(btn.dataset.dtab));
});

function updateDriverMarker(lat, lng) {
  driverPos = { lat: Number(lat), lng: Number(lng) };
  const L = window.L;
  if (!driverMarker) {
    driverMarker = L.marker([driverPos.lat, driverPos.lng], {
      icon: makePinIcon('driver', driverProfile?.body_number?.slice(-3) || 'TG'),
    })
      .addTo(map)
      .bindPopup(`<strong>Your Unit (${escapeHtml(driverProfile?.body_number || '')})</strong>`);
  } else {
    driverMarker.setLatLng([driverPos.lat, driverPos.lng]);
  }
  document.getElementById('driverCoordsPill').textContent =
    `GPS: ${driverPos.lat.toFixed(5)}, ${driverPos.lng.toFixed(5)}`;
}

function renderDriverProfile() {
  if (!driverProfile) return;
  const isOnline = Boolean(driverProfile.is_online);

  floatingOnlineBtn.classList.toggle('is-online', isOnline);
  floatingOnlineLabel.textContent = isOnline
    ? `ONLINE • ${driverProfile.body_number}`
    : 'Offline • Tap to Go Online';

  document.getElementById('driverTodaTitle').textContent = driverProfile.toda_name;
  document.getElementById('driverVerifyBadge').innerHTML = statusBadge(driverProfile.verification_status);
  document.getElementById('profBodyNum').textContent = driverProfile.body_number;
  document.getElementById('profPlateNum').textContent = driverProfile.plate_number;
  document.getElementById('profMtopNum').textContent = driverProfile.mtop_number;

  document.getElementById('dProfPhone').value = currentUser?.phone || '';
  document.getElementById('dProfGcashName').value = driverProfile.gcash_name || '';
  document.getElementById('dProfGcashNum').value = driverProfile.gcash_number || '';

  if (driverProfile.current_lat !== null && driverProfile.current_lng !== null) {
    updateDriverMarker(driverProfile.current_lat, driverProfile.current_lng);
  } else {
    updateDriverMarker(DIGOS_CENTER[0], DIGOS_CENTER[1]);
  }
}

function renderActiveTrip() {
  const card = document.getElementById('driverActiveTripCard');
  if (!activeTrip) {
    card.classList.add('hidden');
    stopAutoDrive();
    if (pickupMarker) { map.removeLayer(pickupMarker); pickupMarker = null; }
    if (dropoffMarker) { map.removeLayer(dropoffMarker); dropoffMarker = null; }
    if (routeLine) { map.removeLayer(routeLine); routeLine = null; }
    return;
  }

  card.classList.remove('hidden');
  document.getElementById('dActiveTitle').textContent = `Trip #${activeTrip.id}`;
  document.getElementById('dActivePassenger').textContent =
    `Passenger: ${activeTrip.passenger_name} (${activeTrip.passenger_phone})`;
  document.getElementById('dActiveBadge').innerHTML = statusBadge(activeTrip.status);
  document.getElementById('dActivePickup').textContent = activeTrip.pickup_address;
  document.getElementById('dActiveDropoff').textContent = activeTrip.dropoff_address;
  document.getElementById('dActiveFare').textContent = formatPhp(activeTrip.total_fare);
  document.getElementById('dActivePay').textContent = activeTrip.payment_method.toUpperCase();
  document.getElementById('dActiveDist').textContent = `${Number(activeTrip.distance_km).toFixed(2)} km`;

  // GCash Verification Card for Driver
  const gBox = document.getElementById('driverGcashBox');
  const confirmToggle = document.getElementById('confirmPaymentToggle');
  const confirmRow = document.getElementById('confirmPaymentRow');
  const gBadge = document.getElementById('driverGcashBadge');
  const completeBtn = document.getElementById('btnCompleteTrip');

  if (activeTrip.payment_method === 'gcash') {
    gBox.classList.remove('hidden');
    document.getElementById('dGcashAmount').textContent = formatPhp(activeTrip.total_fare);
    document.getElementById('dGcashRefDisplay').textContent =
      activeTrip.gcash_ref_no || 'Waiting for passenger to enter Ref #...';
    const confirmed = Boolean(activeTrip.gcash_payment_confirmed);
    confirmToggle.checked = confirmed;
    confirmRow.classList.toggle('confirmed', confirmed);
    gBadge.className = confirmed ? 'badge badge-teal' : 'badge badge-amber';
    gBadge.textContent = confirmed ? 'Payment Confirmed' : 'Unconfirmed';
    completeBtn.disabled = !confirmed;
    completeBtn.title = confirmed ? '' : 'Confirm GCash payment received first';
  } else {
    gBox.classList.add('hidden');
    completeBtn.disabled = false;
    completeBtn.title = '';
  }

  document.getElementById('btnArriving').classList.toggle('hidden', activeTrip.status !== 'accepted');
  document.getElementById('btnStartTrip').classList.toggle(
    'hidden',
    !['accepted', 'arriving'].includes(activeTrip.status)
  );
  completeBtn.classList.toggle('hidden', activeTrip.status !== 'in_progress');

  const L = window.L;
  if (pickupMarker) map.removeLayer(pickupMarker);
  if (dropoffMarker) map.removeLayer(dropoffMarker);
  pickupMarker = L.marker([activeTrip.pickup_lat, activeTrip.pickup_lng], {
    icon: makePinIcon('pickup', 'P'),
  })
    .addTo(map)
    .bindPopup(`<strong>Pickup:</strong> ${escapeHtml(activeTrip.pickup_address)}`);
  dropoffMarker = L.marker([activeTrip.dropoff_lat, activeTrip.dropoff_lng], {
    icon: makePinIcon('dropoff', 'D'),
  })
    .addTo(map)
    .bindPopup(`<strong>Drop-off:</strong> ${escapeHtml(activeTrip.dropoff_address)}`);

  fetchOsrmPolyline(
    [activeTrip.pickup_lat, activeTrip.pickup_lng],
    [activeTrip.dropoff_lat, activeTrip.dropoff_lng]
  ).then((coords) => {
    if (routeLine) map.removeLayer(routeLine);
    routeLine = L.polyline(coords, { color: '#0F4C5C', weight: 5, opacity: 0.8 }).addTo(map);
    const bounds = routeLine.getBounds();
    bounds.extend([driverPos.lat, driverPos.lng]);
    map.fitBounds(bounds, { padding: [45, 45] });
  });
}

// Driver GCash "Confirm Payment Received" Toggle
document.getElementById('confirmPaymentToggle').addEventListener('change', async (e) => {
  if (!activeTrip) return;
  const checked = e.target.checked;
  setInlineError(driverError, '');
  try {
    const res = await apiRequest(`/api/v1/bookings/${activeTrip.id}/confirm-payment`, {
      method: 'PATCH',
      body: { confirmed: checked },
    });
    activeTrip = res.booking;
    renderActiveTrip();
    showToast(
      checked ? 'GCash payment confirmed! You can now complete the trip.' : 'GCash payment marked unconfirmed.',
      checked ? 'success' : 'warning'
    );
  } catch (err) {
    e.target.checked = !checked;
    setInlineError(driverError, err.message);
  }
});

function renderQueue(queue) {
  const container = document.getElementById('bookingQueueList');
  document.getElementById('queueCountBadge').textContent = `${queue.length} open`;
  if (!queue.length) {
    container.innerHTML = `<div class="muted small">No open booking requests right now.</div>`;
    return;
  }

  container.innerHTML = queue
    .map(
      (b) => `
      <div class="list-item">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;">
          <strong style="color:var(--teal);font-size:1rem;">${formatPhp(b.total_fare)}</strong>
          <div style="display:flex;gap:0.35rem;">
            <span class="badge badge-slate">${b.payment_method.toUpperCase()}</span>
            <span class="badge badge-amber">${Number(b.pickup_distance_km || 0).toFixed(2)} km away</span>
          </div>
        </div>
        <div class="small" style="margin:0.45rem 0;">
          <div><strong>Passenger:</strong> ${escapeHtml(b.passenger_name)} (${escapeHtml(b.passenger_discount_type)})</div>
          <div><strong style="color:var(--teal);">Pickup:</strong> ${escapeHtml(b.pickup_address)}</div>
          <div><strong style="color:var(--amber-dark);">Drop-off:</strong> ${escapeHtml(b.dropoff_address)}</div>
          <div class="muted">Trip: ${Number(b.distance_km).toFixed(2)} km • Est. ${b.eta_minutes} min • ${b.booking_type === 'scheduled' ? 'Scheduled' : 'Now'}</div>
          ${b.scheduled_at ? `<div class="muted">Scheduled: ${formatDateTime(b.scheduled_at)}</div>` : ''}
        </div>
        <button type="button" class="btn btn-accent btn-sm btn-block accept-booking-btn" data-id="${b.id}" ${activeTrip ? 'disabled' : ''}>
          ${activeTrip ? 'Finish Active Trip First' : `Accept Ride #${b.id}`}
        </button>
      </div>`
    )
    .join('');

  container.querySelectorAll('.accept-booking-btn').forEach((btn) => {
    btn.addEventListener('click', () => acceptBooking(Number(btn.dataset.id)));
  });
}

function renderHistory(bookings) {
  const container = document.getElementById('driverHistoryList');
  const past = bookings.filter((b) => ['completed', 'cancelled'].includes(b.status));
  if (!past.length) {
    container.innerHTML = `<div class="muted small">No completed trips yet.</div>`;
    return;
  }
  container.innerHTML = past
    .slice(0, 15)
    .map(
      (b) => `
      <div class="list-item">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.4rem;">
          <strong>Trip #${b.id} &bull; ${formatPhp(b.total_fare)}</strong>
          <div style="display:flex;gap:0.3rem;">
            <span class="badge badge-slate">${escapeHtml(b.payment_method.toUpperCase())}</span>
            ${statusBadge(b.status)}
          </div>
        </div>
        <div class="small muted" style="margin-top:0.25rem;">
          ${escapeHtml(b.pickup_address)} → ${escapeHtml(b.dropoff_address)}
        </div>
        ${b.gcash_ref_no ? `<div class="small mono muted">GCash Ref: ${escapeHtml(b.gcash_ref_no)}</div>` : ''}
        <div class="small muted">${formatDateTime(b.updated_at || b.created_at)}</div>
      </div>`
    )
    .join('');
}

async function refreshDriverData() {
  try {
    const qs = currentUser?.role === 'superadmin' ? '?as=driver' : '';
    const data = await apiRequest(`/api/v1/bookings${qs}`);
    driverProfile = data.driver;
    const ownBookings = data.bookings || [];
    activeTrip =
      ownBookings.find((b) => ['accepted', 'arriving', 'in_progress'].includes(b.status)) || null;

    const e = data.earnings_today || {};
    document.getElementById('earningsTotal').textContent = formatPhp(e.total_php || 0);
    document.getElementById('earningsCash').textContent = formatPhp(e.cash_php || 0);
    document.getElementById('earningsGcash').textContent = formatPhp(e.gcash_php || 0);
    document.getElementById('earningsTrips').textContent = String(e.trips || 0);
    document.getElementById('summaryTripsBadge').textContent = `${e.trips || 0} trip${e.trips === 1 ? '' : 's'}`;

    renderDriverProfile();
    renderActiveTrip();
    renderQueue(data.queue || []);
    renderHistory(ownBookings);
  } catch (err) {
    setInlineError(driverError, err.message);
  }
}

// Floating Online/Offline Toggle
floatingOnlineBtn.addEventListener('click', async () => {
  setInlineError(driverError, '');
  const nextOnline = !driverProfile?.is_online;
  try {
    const res = await apiRequest('/api/v1/driver/status', {
      method: 'PATCH',
      body: {
        is_online: nextOnline,
        lat: driverPos.lat,
        lng: driverPos.lng,
      },
    });
    driverProfile = res.driver;
    renderDriverProfile();
    showToast(nextOnline ? 'You are now ONLINE for Digos dispatch.' : 'You are now OFFLINE.', 'success');
  } catch (err) {
    setInlineError(driverError, err.message);
    showToast(err.message, 'error');
  }
});

// Save Driver Profile (Phone + GCash Name/Number)
document.getElementById('driverProfileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('driverProfileError');
  setInlineError(errEl, '');
  const btn = document.getElementById('saveDriverProfileBtn');
  btn.disabled = true;
  try {
    const { user } = await apiRequest('/api/v1/driver/profile', {
      method: 'PATCH',
      body: {
        phone: document.getElementById('dProfPhone').value.trim(),
        gcash_name: document.getElementById('dProfGcashName').value.trim(),
        gcash_number: document.getElementById('dProfGcashNum').value.trim(),
      },
    });
    currentUser = user;
    driverProfile = user.driver;
    renderDriverProfile();
    showToast('Driver phone & GCash details saved!', 'success');
  } catch (err) {
    setInlineError(errEl, err.message);
  } finally {
    btn.disabled = false;
  }
});

async function acceptBooking(bookingId) {
  setInlineError(driverError, '');
  try {
    await apiRequest(`/api/v1/bookings/${bookingId}/accept`, { method: 'PATCH' });
    showToast(`Accepted Ride #${bookingId}! Head to pickup.`, 'success');
    await refreshDriverData();
  } catch (err) {
    setInlineError(driverError, err.message);
    showToast(err.message, 'error');
  }
}

async function updateTripStatus(nextStatus) {
  if (!activeTrip) return;
  setInlineError(driverError, '');
  try {
    await apiRequest(`/api/v1/bookings/${activeTrip.id}/status`, {
      method: 'PATCH',
      body: { status: nextStatus },
    });
    showToast(`Trip #${activeTrip.id} marked as ${nextStatus.replace('_', ' ')}.`, 'success');
    await refreshDriverData();
  } catch (err) {
    setInlineError(driverError, err.message);
    showToast(err.message, 'error');
  }
}

document.getElementById('btnArriving').addEventListener('click', () => updateTripStatus('arriving'));
document.getElementById('btnStartTrip').addEventListener('click', () => updateTripStatus('in_progress'));
document.getElementById('btnCompleteTrip').addEventListener('click', () => updateTripStatus('completed'));
document.getElementById('btnDriverCancel').addEventListener('click', () => updateTripStatus('cancelled'));

// Simulate GPS Move
async function simulateGpsStep() {
  if (activeTrip) {
    const targetLat = activeTrip.status === 'in_progress' ? activeTrip.dropoff_lat : activeTrip.pickup_lat;
    const targetLng = activeTrip.status === 'in_progress' ? activeTrip.dropoff_lng : activeTrip.pickup_lng;
    const dLat = targetLat - driverPos.lat;
    const dLng = targetLng - driverPos.lng;
    const dist = Math.hypot(dLat, dLng);
    const stepFrac = dist < 0.0012 ? 1.0 : 0.28;
    driverPos = {
      lat: Number((driverPos.lat + dLat * stepFrac).toFixed(6)),
      lng: Number((driverPos.lng + dLng * stepFrac).toFixed(6)),
    };
  } else {
    const angle = Math.random() * Math.PI * 2;
    driverPos = {
      lat: Number((driverPos.lat + Math.cos(angle) * 0.0014).toFixed(6)),
      lng: Number((driverPos.lng + Math.sin(angle) * 0.0014).toFixed(6)),
    };
  }

  try {
    const res = await apiRequest('/api/v1/driver/location', {
      method: 'POST',
      body: { lat: driverPos.lat, lng: driverPos.lng },
    });
    updateDriverMarker(res.location.lat, res.location.lng);
    map.panTo([res.location.lat, res.location.lng], { animate: true });
    if (res.location.live_eta_minutes) {
      document.getElementById('gpsStatusHint').textContent =
        `Broadcasted GPS! Live ETA to ${activeTrip?.status === 'in_progress' ? 'drop-off' : 'pickup'}: ~${res.location.live_eta_minutes} min.`;
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function stopAutoDrive() {
  if (autoDriveTimer) {
    clearInterval(autoDriveTimer);
    autoDriveTimer = null;
    document.getElementById('autoDriveBtn').textContent = 'Auto-Drive: Off';
  }
}

document.getElementById('simulateGpsBtn').addEventListener('click', simulateGpsStep);
document.getElementById('topSimulateGpsBtn').addEventListener('click', simulateGpsStep);
document.getElementById('autoDriveBtn').addEventListener('click', () => {
  if (autoDriveTimer) {
    stopAutoDrive();
  } else {
    simulateGpsStep();
    autoDriveTimer = setInterval(simulateGpsStep, 2500);
    document.getElementById('autoDriveBtn').textContent = 'Auto-Drive: On';
    showToast('Auto-Drive GPS simulation started (every 2.5s).', 'info');
  }
});

// Driver SOS Modal
function toggleSosModal(show) {
  document.getElementById('driverSosModal').classList.toggle('hidden', !show);
}
document.getElementById('driverSosBtn').addEventListener('click', () => toggleSosModal(true));
document.getElementById('closeDriverSosBtn').addEventListener('click', () => toggleSosModal(false));
document.getElementById('cancelDriverSosBtn').addEventListener('click', () => toggleSosModal(false));
document.getElementById('sendDriverSosBtn').addEventListener('click', async () => {
  const errEl = document.getElementById('driverSosError');
  setInlineError(errEl, '');
  try {
    await apiRequest('/api/v1/sos', {
      method: 'POST',
      body: {
        booking_id: activeTrip ? activeTrip.id : null,
        lat: driverPos.lat,
        lng: driverPos.lng,
        message: document.getElementById('driverSosMsg').value.trim(),
      },
    });
    toggleSosModal(false);
    showToast('Driver SOS sent to Digos LGU Operations!', 'error', 7000);
  } catch (err) {
    setInlineError(errEl, err.message);
  }
});

async function doLogout() {
  stopAutoDrive();
  await apiRequest('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
  window.location.href = '/';
}
document.getElementById('logoutBtn').addEventListener('click', doLogout);
document.getElementById('mobileDriverLogoutBtn').addEventListener('click', doLogout);

async function bootstrap() {
  try {
    const { user } = await apiRequest('/api/v1/auth/me');
    if (user.role !== 'driver' && user.role !== 'superadmin') {
      window.location.href = user.role === 'admin' ? '/admin' : '/passenger';
      return;
    }
    currentUser = user;
    mountSuperadminSwitcher(user, '/driver');
    document.getElementById('driverHeaderName').textContent = user.full_name;
    await refreshDriverData();

    connectSse({
      onStatusChange: (connected) => {
        document.getElementById('sseDot').classList.toggle('connected', connected);
      },
      onEvent: (evtName, payload) => {
        if (evtName === 'booking_created') {
          showToast(
            `New Ride Request #${payload.booking?.id}: ${formatPhp(payload.booking?.total_fare)} (${payload.booking?.pickup_address})`,
            'warning',
            6000
          );
          refreshDriverData();
        } else if (evtName === 'booking_updated' || evtName === 'driver_verified') {
          if (payload.booking?.gcash_ref_no && activeTrip && payload.booking.id === activeTrip.id) {
            showToast(`Passenger submitted GCash Ref #: ${payload.booking.gcash_ref_no}`, 'info');
          }
          refreshDriverData();
        } else if (evtName === 'fare_updated') {
          showToast(`Digos LGU updated fuel tier to ${payload.active_fuel_tier?.label}.`, 'info');
        }
      },
    });
  } catch {
    window.location.href = '/';
  }
}

bootstrap();
