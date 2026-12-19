import { apiRequest, connectSse } from './api.js';
import { createDigosMap, fetchOsrmPolyline, makePinIcon } from './map.js';
import {
  cacheActiveTripOffline,
  getCachedTripAndHotlines,
  initPwaAndOfflineBanner,
} from './offline.js';
import {
  DIGOS_LANDMARKS,
  escapeHtml,
  formatDateTime,
  formatPhp,
  initials,
  mountSuperadminSwitcher,
  renderGcashQrSvg,
  renderHotlinesHtml,
  setInlineError,
  showToast,
  statusBadge,
} from './ui.js';

let currentUser = null;
let activeBooking = null;
let allBookings = [];
let tapMode = 'pickup';
let lastEstimate = null;
let currentTab = 'book';

let pickupPoint = { lat: DIGOS_LANDMARKS[1].lat, lng: DIGOS_LANDMARKS[1].lng, address: DIGOS_LANDMARKS[1].name };
let dropoffPoint = { lat: DIGOS_LANDMARKS[0].lat, lng: DIGOS_LANDMARKS[0].lng, address: DIGOS_LANDMARKS[0].name };

const map = createDigosMap('passengerMap');
let pickupMarker = null;
let dropoffMarker = null;
let routePolyline = null;
let assignedDriverMarker = null;
const onlineDriverMarkers = new Map();

// DOM refs
const passengerSheet = document.getElementById('passengerSheet');
const sheetHeaderTitle = document.getElementById('sheetHeaderTitle');
const sheetToggleLabel = document.getElementById('sheetToggleLabel');
const bookingError = document.getElementById('bookingError');
const pickupInput = document.getElementById('pickupAddress');
const dropoffInput = document.getElementById('dropoffAddress');
const bookingTypeSelect = document.getElementById('bookingType');
const scheduledAtGroup = document.getElementById('scheduledAtGroup');
const scheduledAtInput = document.getElementById('scheduledAt');
const tripTypeSelect = document.getElementById('tripType');
const paymentSelect = document.getElementById('paymentMethod');
const prebookGcashCard = document.getElementById('prebookGcashCard');
const gcashRefInput = document.getElementById('gcashRefNo');

document.getElementById('sosHotlinesBox').innerHTML = renderHotlinesHtml();
document.getElementById('prebookGcashQr').innerHTML = renderGcashQrSvg('TUKTUKGO-DIGOS-GCASH');
initPwaAndOfflineBanner(document.getElementById('offlineBanner'));

// Modal helpers
function openModal(id) {
  document.getElementById(id)?.classList.remove('hidden');
}
function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
}
document.querySelectorAll('[data-close-modal]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
});

// Collapsible Bottom Sheet (Mobile-First)
function setSheetCollapsed(collapsed) {
  passengerSheet.classList.toggle('sheet-collapsed', collapsed);
  sheetToggleLabel.textContent = collapsed ? 'Expand' : 'Collapse';
}

document.getElementById('sheetToggleHandle').addEventListener('click', () => {
  if (currentTab !== 'book') {
    switchPassengerTab('book');
    return;
  }
  setSheetCollapsed(!passengerSheet.classList.contains('sheet-collapsed'));
});

function switchPassengerTab(tabKey) {
  currentTab = tabKey;
  document.querySelectorAll('.grab-nav-btn[data-ptab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.ptab === tabKey);
  });
  document.getElementById('pTabBook').classList.toggle('hidden', tabKey !== 'book');
  document.getElementById('pTabTrips').classList.toggle('hidden', tabKey !== 'trips');
  document.getElementById('pTabProfile').classList.toggle('hidden', tabKey !== 'profile');

  setSheetCollapsed(false);
  passengerSheet.classList.toggle('sheet-full', tabKey !== 'book');

  const titles = { book: 'Book a Ride', trips: 'My Trips & History', profile: 'Commuter Profile' };
  sheetHeaderTitle.textContent = titles[tabKey] || 'TuktukGo';
  sheetToggleLabel.textContent = tabKey === 'book' ? 'Collapse' : 'Back to Map';
  if (tabKey === 'book') {
    setTimeout(() => map.invalidateSize(), 150);
  }
}

document.querySelectorAll('.grab-nav-btn[data-ptab]').forEach((btn) => {
  btn.addEventListener('click', () => switchPassengerTab(btn.dataset.ptab));
});

function setTapMode(mode) {
  tapMode = mode;
  document.getElementById('modePickupBtn').className =
    mode === 'pickup' ? 'btn btn-primary btn-sm' : 'btn btn-outline btn-sm';
  document.getElementById('modeDropoffBtn').className =
    mode === 'dropoff' ? 'btn btn-accent btn-sm' : 'btn btn-outline btn-sm';
  document.getElementById('mapInstructionPill').textContent =
    mode === 'pickup'
      ? 'Tap map: Pickup (P) or drag pins'
      : 'Tap map: Drop-off (D) or drag pins';
}

document.getElementById('modePickupBtn').addEventListener('click', () => setTapMode('pickup'));
document.getElementById('modeDropoffBtn').addEventListener('click', () => setTapMode('dropoff'));

// "Use My Current Location" GPS Button
document.getElementById('useMyLocationBtn').addEventListener('click', () => {
  const btn = document.getElementById('useMyLocationBtn');
  if (!('geolocation' in navigator)) {
    showToast('Geolocation is not supported on this device/browser.', 'error');
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Locating...';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      btn.disabled = false;
      btn.textContent = 'GPS';
      const lat = Number(pos.coords.latitude.toFixed(6));
      const lng = Number(pos.coords.longitude.toFixed(6));
      // Check Digos City bounds gracefully; if tester is on laptop outside Digos, inform cleanly
      if (lat < 6.40 || lat > 7.15 || lng < 125.00 || lng > 125.75) {
        showToast(
          'Your GPS is outside Digos City bounds — pinning Digos City Hall for demo.',
          'warning',
          5000
        );
        setPickup(DIGOS_LANDMARKS[0].lat, DIGOS_LANDMARKS[0].lng, 'My Current Location (Digos City Center)');
        map.setView([DIGOS_LANDMARKS[0].lat, DIGOS_LANDMARKS[0].lng], 16);
        return;
      }
      setPickup(lat, lng, `My Current Location (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
      map.setView([lat, lng], 16);
      showToast('Pickup pin moved to your current GPS location!', 'success');
    },
    (err) => {
      btn.disabled = false;
      btn.textContent = 'GPS';
      showToast(`Unable to read GPS (${err.message}). Tap the map or choose a Digos landmark.`, 'warning');
    },
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 10000 }
  );
});

bookingTypeSelect.addEventListener('change', () => {
  const isSched = bookingTypeSelect.value === 'scheduled';
  scheduledAtGroup.classList.toggle('hidden', !isSched);
  if (isSched && !scheduledAtInput.value) {
    const soon = new Date(Date.now() + 30 * 60000);
    scheduledAtInput.value = new Date(soon.getTime() - soon.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
  }
});

paymentSelect.addEventListener('change', () => {
  prebookGcashCard.classList.toggle('hidden', paymentSelect.value !== 'gcash');
});

tripTypeSelect.addEventListener('change', () => requestFareEstimate());

function renderLandmarkChips() {
  const pContainer = document.getElementById('pickupPresets');
  const dContainer = document.getElementById('dropoffPresets');
  const topLandmarks = DIGOS_LANDMARKS.slice(0, 5);

  pContainer.innerHTML = topLandmarks
    .map(
      (lm, idx) =>
        `<button type="button" class="chip" data-kind="pickup" data-idx="${idx}">${escapeHtml(lm.name.split(' (')[0])}</button>`
    )
    .join('');
  dContainer.innerHTML = topLandmarks
    .map(
      (lm, idx) =>
        `<button type="button" class="chip" data-kind="dropoff" data-idx="${idx}">${escapeHtml(lm.name.split(' (')[0])}</button>`
    )
    .join('');

  document.querySelectorAll('.chip[data-kind]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const lm = topLandmarks[Number(chip.dataset.idx)];
      if (chip.dataset.kind === 'pickup') {
        setPickup(lm.lat, lm.lng, lm.name);
      } else {
        setDropoff(lm.lat, lm.lng, lm.name);
      }
    });
  });
}

function updatePinsAndEstimate() {
  const L = window.L;
  if (!pickupMarker) {
    pickupMarker = L.marker([pickupPoint.lat, pickupPoint.lng], {
      icon: makePinIcon('pickup', 'P'),
      draggable: true,
    })
      .addTo(map)
      .bindPopup('Pickup Pin (drag to adjust)');
    pickupMarker.on('dragend', () => {
      const pos = pickupMarker.getLatLng();
      pickupPoint = {
        lat: Number(pos.lat.toFixed(6)),
        lng: Number(pos.lng.toFixed(6)),
        address: `Pinned Pickup (${pos.lat.toFixed(4)}, ${pos.lng.toFixed(4)})`,
      };
      pickupInput.value = pickupPoint.address;
      requestFareEstimate();
    });
  } else {
    pickupMarker.setLatLng([pickupPoint.lat, pickupPoint.lng]);
  }

  if (!dropoffMarker) {
    dropoffMarker = L.marker([dropoffPoint.lat, dropoffPoint.lng], {
      icon: makePinIcon('dropoff', 'D'),
      draggable: true,
    })
      .addTo(map)
      .bindPopup('Drop-off Pin (drag to adjust)');
    dropoffMarker.on('dragend', () => {
      const pos = dropoffMarker.getLatLng();
      dropoffPoint = {
        lat: Number(pos.lat.toFixed(6)),
        lng: Number(pos.lng.toFixed(6)),
        address: `Pinned Drop-off (${pos.lat.toFixed(4)}, ${pos.lng.toFixed(4)})`,
      };
      dropoffInput.value = dropoffPoint.address;
      requestFareEstimate();
    });
  } else {
    dropoffMarker.setLatLng([dropoffPoint.lat, dropoffPoint.lng]);
  }

  pickupInput.value = pickupPoint.address;
  dropoffInput.value = dropoffPoint.address;
  requestFareEstimate();
}

function setPickup(lat, lng, address) {
  pickupPoint = {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    address: address || `Digos Pickup (${lat.toFixed(4)}, ${lng.toFixed(4)})`,
  };
  updatePinsAndEstimate();
}

function setDropoff(lat, lng, address) {
  dropoffPoint = {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    address: address || `Digos Drop-off (${lat.toFixed(4)}, ${lng.toFixed(4)})`,
  };
  updatePinsAndEstimate();
}

map.on('click', (e) => {
  if (activeBooking && ['accepted', 'arriving', 'in_progress'].includes(activeBooking.status)) {
    return;
  }
  const { lat, lng } = e.latlng;
  if (tapMode === 'pickup') {
    setPickup(lat, lng, `Digos Pickup (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
    setTapMode('dropoff');
  } else {
    setDropoff(lat, lng, `Digos Drop-off (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
  }
});

let estimateTimer = null;
function requestFareEstimate() {
  clearTimeout(estimateTimer);
  estimateTimer = setTimeout(doFareEstimate, 160);
}

async function doFareEstimate() {
  setInlineError(bookingError, '');
  try {
    const data = await apiRequest('/api/v1/fares/estimate', {
      method: 'POST',
      body: {
        pickup_lat: pickupPoint.lat,
        pickup_lng: pickupPoint.lng,
        dropoff_lat: dropoffPoint.lat,
        dropoff_lng: dropoffPoint.lng,
        trip_type: tripTypeSelect.value,
      },
    });
    lastEstimate = data;
    renderFareBreakdown(data.fare, data.route);
    drawRoute(data.route.coordinates);
  } catch (err) {
    setInlineError(bookingError, err.message);
  }
}

function drawRoute(coords) {
  const L = window.L;
  if (routePolyline) map.removeLayer(routePolyline);
  if (Array.isArray(coords) && coords.length >= 2) {
    routePolyline = L.polyline(coords, {
      color: '#0F4C5C',
      weight: 5,
      opacity: 0.85,
    }).addTo(map);
    map.fitBounds(routePolyline.getBounds(), { padding: [45, 45] });
  }
}

function renderFareBreakdown(fare, route) {
  // Clean commuter-facing ordinance subtitle (never shows "(Editable by Admin)")
  document.getElementById('fareOrdinanceSubtitle').textContent =
    `Digos City Ordinance Rate • Fuel Tier: ${fare.fuel_tier_label}`;
  document.getElementById('fareFuelTierBadge').textContent =
    `Fuel: ${fare.fuel_tier_label} (+${formatPhp(fare.fuel_surcharge_applied)})`;
  document.getElementById('fbBaseKm').textContent = Number(fare.base_km).toFixed(1);
  document.getElementById('fbBaseFare').textContent = formatPhp(fare.base_fare);
  document.getElementById('fbExtraKm').textContent = Number(fare.extra_km).toFixed(2);
  document.getElementById('fbDistanceCharge').textContent = formatPhp(fare.distance_fare_applied);

  const specRow = document.getElementById('fbSpecialRow');
  if (fare.special_adjustment > 0) {
    specRow.classList.remove('hidden');
    document.getElementById('fbSpecialAmount').textContent = `+${formatPhp(fare.special_adjustment)}`;
  } else {
    specRow.classList.add('hidden');
  }

  document.getElementById('fbFuelSurcharge').textContent = `+${formatPhp(fare.fuel_surcharge_applied)}`;
  const discLabel =
    fare.discount_type !== 'none'
      ? `20% ${fare.discount_type.toUpperCase()} Discount`
      : 'Statutory Discount (0%)';
  document.getElementById('fbDiscountLabel').textContent = discLabel;
  document.getElementById('fbDiscountAmount').textContent = `-${formatPhp(fare.discount_applied)}`;
  document.getElementById('fbTotalFare').textContent = formatPhp(fare.total_fare);
  document.getElementById('prebookGcashFare').textContent = formatPhp(fare.total_fare);
  document.getElementById('fbRouteSummary').textContent =
    `${Number(fare.distance_km).toFixed(2)} km • Est. ${route.eta_minutes} min (${route.source === 'osrm' ? 'Road-snapped' : 'Estimated'})`;
}

function renderOnlineDrivers(drivers) {
  const L = window.L;
  const activeIds = new Set();
  for (const d of drivers || []) {
    if (!d.is_online || d.current_lat === null || d.current_lng === null) continue;
    activeIds.add(d.id);
    if (onlineDriverMarkers.has(d.id)) {
      onlineDriverMarkers.get(d.id).setLatLng([d.current_lat, d.current_lng]);
    } else {
      const m = L.marker([d.current_lat, d.current_lng], {
        icon: makePinIcon('driver', 'TG'),
      })
        .addTo(map)
        .bindPopup(
          `<strong>${escapeHtml(d.driver_name || 'Verified Driver')}</strong><br/>${escapeHtml(d.toda_name)}<br/>Body # ${escapeHtml(d.body_number)}`
        );
      onlineDriverMarkers.set(d.id, m);
    }
  }
  for (const [id, marker] of onlineDriverMarkers.entries()) {
    if (!activeIds.has(id)) {
      map.removeLayer(marker);
      onlineDriverMarkers.delete(id);
    }
  }
  document.getElementById('onlineDriversCountPill').textContent =
    `${onlineDriverMarkers.size} driver${onlineDriverMarkers.size === 1 ? '' : 's'} online`;
}

function renderActiveTrip() {
  const card = document.getElementById('activeTripCard');
  if (!activeBooking) {
    card.classList.add('hidden');
    if (assignedDriverMarker) {
      map.removeLayer(assignedDriverMarker);
      assignedDriverMarker = null;
    }
    cacheActiveTripOffline(null);
    return;
  }

  cacheActiveTripOffline(activeBooking);
  card.classList.remove('hidden');
  document.getElementById('activeTripTitle').textContent = `Trip #${activeBooking.id}`;
  document.getElementById('activeTripSub').textContent =
    activeBooking.booking_type === 'scheduled'
      ? `Scheduled for ${formatDateTime(activeBooking.scheduled_at)}`
      : `Booked ${formatDateTime(activeBooking.created_at)}`;
  document.getElementById('activeTripBadge').innerHTML = statusBadge(activeBooking.status);

  const stages = [
    { key: 'accepted', label: 'Accepted' },
    { key: 'arriving', label: 'Arriving' },
    { key: 'in_progress', label: 'On Trip' },
    { key: 'completed', label: 'Arrived' },
  ];
  const order = ['requested', 'accepted', 'arriving', 'in_progress', 'completed'];
  const idx = order.indexOf(activeBooking.status);
  document.getElementById('activeTripStepper').innerHTML = stages
    .map((s, i) => {
      const r = i + 1;
      const cls = idx > r ? 'done' : idx === r ? 'current' : '';
      return `<div class="step-item ${cls}">${s.label}</div>`;
    })
    .join('');

  document.getElementById('activePickupText').textContent = activeBooking.pickup_address;
  document.getElementById('activeDropoffText').textContent = activeBooking.dropoff_address;
  document.getElementById('activeDistText').textContent = `${Number(activeBooking.distance_km).toFixed(2)} km`;
  document.getElementById('activeEtaText').textContent = `${activeBooking.eta_minutes} min`;
  document.getElementById('activeFareText').textContent = formatPhp(activeBooking.total_fare);
  document.getElementById('openTrackLinkBtn').href = `/track/${activeBooking.share_token}`;

  const canCancel = ['requested', 'accepted'].includes(activeBooking.status);
  document.getElementById('cancelTripBtn').classList.toggle('hidden', !canCancel);

  // GCash Manual Payment Card on Active Trip
  const gcashBox = document.getElementById('activeGcashBox');
  if (activeBooking.payment_method === 'gcash') {
    gcashBox.classList.remove('hidden');
    document.getElementById('activeGcashAmount').textContent = formatPhp(activeBooking.total_fare);
    const gName = activeBooking.driver_gcash_name || activeBooking.driver_name || 'Assigned once driver accepts';
    const gNum = activeBooking.driver_gcash_number || activeBooking.driver_phone || 'Pending driver match';
    document.getElementById('activeGcashDriverName').textContent = gName;
    document.getElementById('activeGcashDriverNum').textContent = gNum;
    document.getElementById('activeGcashQr').innerHTML = renderGcashQrSvg(`${gName}-${gNum}-${activeBooking.total_fare}`);
    document.getElementById('activeGcashRefInput').value = activeBooking.gcash_ref_no || '';

    const gBadge = document.getElementById('activeGcashStatusBadge');
    if (activeBooking.gcash_payment_confirmed) {
      gBadge.className = 'badge badge-teal';
      gBadge.textContent = 'Payment Confirmed';
    } else if (activeBooking.gcash_ref_no) {
      gBadge.className = 'badge badge-amber';
      gBadge.textContent = 'Ref Sent • Pending Driver';
    } else {
      gBadge.className = 'badge badge-amber';
      gBadge.textContent = 'Awaiting Ref #';
    }
  } else {
    gcashBox.classList.add('hidden');
  }

  const drvInfo = document.getElementById('activeDriverInfo');
  if (activeBooking.driver_id) {
    drvInfo.innerHTML = `
      <div class="driver-identity">
        <div class="driver-avatar">${escapeHtml(initials(activeBooking.driver_name))}</div>
        <div>
          <strong style="display:block;">${escapeHtml(activeBooking.driver_name)}</strong>
          <div class="small muted">${escapeHtml(activeBooking.toda_name)} &bull; ${escapeHtml(activeBooking.driver_phone || '')}</div>
          <div class="small mono" style="margin-top:2px;">
            Body: <strong>${escapeHtml(activeBooking.body_number)}</strong> &bull;
            Plate: <strong>${escapeHtml(activeBooking.plate_number)}</strong> &bull;
            MTOP: <strong>${escapeHtml(activeBooking.mtop_number)}</strong>
          </div>
        </div>
      </div>
    `;
    if (activeBooking.driver_lat !== null && activeBooking.driver_lng !== null) {
      updateAssignedDriverPin(activeBooking.driver_lat, activeBooking.driver_lng);
    }
  } else {
    drvInfo.innerHTML = `
      <div class="inline-info" style="margin:0.5rem 0;">
        Broadcasting locked fare (${formatPhp(activeBooking.total_fare)}) to verified Digos TODA drivers...
      </div>
    `;
  }

  pickupPoint = {
    lat: activeBooking.pickup_lat,
    lng: activeBooking.pickup_lng,
    address: activeBooking.pickup_address,
  };
  dropoffPoint = {
    lat: activeBooking.dropoff_lat,
    lng: activeBooking.dropoff_lng,
    address: activeBooking.dropoff_address,
  };
  pickupMarker?.setLatLng([pickupPoint.lat, pickupPoint.lng]);
  dropoffMarker?.setLatLng([dropoffPoint.lat, dropoffPoint.lng]);
  fetchOsrmPolyline(
    [activeBooking.pickup_lat, activeBooking.pickup_lng],
    [activeBooking.dropoff_lat, activeBooking.dropoff_lng]
  ).then(drawRoute);
}

// Save GCash Reference Number on Active Trip
document.getElementById('saveActiveGcashRefBtn').addEventListener('click', async () => {
  if (!activeBooking) return;
  const refNo = document.getElementById('activeGcashRefInput').value.trim();
  if (refNo.length < 4) {
    showToast('Enter your GCash Reference Number (at least 4 characters).', 'error');
    return;
  }
  const btn = document.getElementById('saveActiveGcashRefBtn');
  btn.disabled = true;
  try {
    await apiRequest(`/api/v1/bookings/${activeBooking.id}/gcash`, {
      method: 'PATCH',
      body: { gcash_ref_no: refNo },
    });
    showToast('GCash Reference Number sent to your driver!', 'success');
    await refreshBookings();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

function updateAssignedDriverPin(lat, lng) {
  const L = window.L;
  if (!assignedDriverMarker) {
    assignedDriverMarker = L.marker([lat, lng], {
      icon: makePinIcon('driver', activeBooking?.body_number?.slice(-3) || 'TG'),
    })
      .addTo(map)
      .bindPopup(
        `<strong>Your Driver:</strong> ${escapeHtml(activeBooking?.driver_name || '')} (${escapeHtml(activeBooking?.body_number || '')})`
      );
  } else {
    assignedDriverMarker.setLatLng([lat, lng]);
  }
}

function renderHistory() {
  const container = document.getElementById('historyList');
  if (!allBookings.length) {
    container.innerHTML = `<div class="muted small">No rides recorded yet.</div>`;
    return;
  }
  container.innerHTML = allBookings
    .slice(0, 15)
    .map(
      (b) => `
      <div class="list-item">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;">
          <strong>Trip #${b.id} &bull; ${formatPhp(b.total_fare)}</strong>
          <div style="display:flex;gap:0.35rem;align-items:center;">
            <span class="badge badge-slate">${escapeHtml(b.payment_method.toUpperCase())}</span>
            ${statusBadge(b.status)}
          </div>
        </div>
        <div class="small" style="margin-top:0.35rem;">
          <div><strong style="color:var(--teal);">From:</strong> ${escapeHtml(b.pickup_address)}</div>
          <div><strong style="color:var(--amber-dark);">To:</strong> ${escapeHtml(b.dropoff_address)}</div>
          ${b.gcash_ref_no ? `<div class="mono muted">GCash Ref: ${escapeHtml(b.gcash_ref_no)} ${b.gcash_payment_confirmed ? '• Confirmed' : ''}</div>` : ''}
        </div>
        <div class="muted small" style="margin-top:0.35rem;display:flex;justify-content:space-between;flex-wrap:wrap;gap:0.35rem;">
          <span>${b.body_number ? `${escapeHtml(b.toda_name)} (${escapeHtml(b.body_number)})` : 'No driver assigned'}</span>
          <span>${formatDateTime(b.created_at)}</span>
        </div>
      </div>`
    )
    .join('');

  const sel = document.getElementById('complaintBookingId');
  sel.innerHTML =
    `<option value="">General Complaint (No specific trip)</option>` +
    allBookings
      .map(
        (b) =>
          `<option value="${b.id}">Trip #${b.id} — ${escapeHtml(b.pickup_address)} → ${escapeHtml(b.dropoff_address)} (${formatPhp(b.total_fare)})</option>`
      )
      .join('');
}

// Profile UI & Saving
function hydrateProfileForm(user) {
  document.getElementById('userNamePill').textContent = user.full_name;
  document.getElementById('profileEmailSub').textContent =
    `${user.email}${user.phone_verified ? ' • Phone Verified' : ''}`;
  document.getElementById('profFullName').value = user.full_name || '';
  document.getElementById('profPhone').value = user.phone || '';
  document.getElementById('profEmergName').value = user.emergency_contact_name || '';
  document.getElementById('profEmergPhone').value = user.emergency_contact_phone || '';
  document.getElementById('profDiscountType').value = user.discount_type || 'none';
  document.getElementById('profDiscountIdRef').value = user.discount_id_ref || '';

  const showIdBox = user.discount_type && user.discount_type !== 'none';
  document.getElementById('profIdUploadWrap').classList.toggle('hidden', !showIdBox);
  document.getElementById('profFileHint').textContent = user.discount_id_ref
    ? `Attached ID Ref: ${user.discount_id_ref}`
    : 'Upload an ID photo or enter your School / OSCA / PWD ID number for verification.';

  const badgeEl = document.getElementById('profileDiscountStatusBadge');
  if (user.discount_type === 'none') {
    badgeEl.innerHTML = `<span class="badge badge-slate">Regular</span>`;
  } else if (user.discount_verification_status === 'verified') {
    badgeEl.innerHTML = `<span class="badge badge-teal">Verified ${escapeHtml(user.discount_type.toUpperCase())} ID</span>`;
  } else {
    badgeEl.innerHTML = `<span class="badge badge-amber">ID Pending Review</span>`;
  }

  document.getElementById('discountBadge').textContent =
    user.discount_type !== 'none'
      ? `20% ${user.discount_type.toUpperCase()}`
      : 'Regular Fare';
}

document.getElementById('profDiscountType').addEventListener('change', (e) => {
  document.getElementById('profIdUploadWrap').classList.toggle('hidden', e.target.value === 'none');
});

document.getElementById('profDiscountFile').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) {
    const idInput = document.getElementById('profDiscountIdRef');
    if (!idInput.value.trim()) {
      idInput.value = `UPLOAD:${file.name}`;
    }
    document.getElementById('profFileHint').textContent = `Selected file: ${file.name}`;
  }
});

document.getElementById('passengerProfileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('profileError');
  setInlineError(errEl, '');
  const btn = document.getElementById('saveProfileBtn');
  btn.disabled = true;
  try {
    const { user } = await apiRequest('/api/v1/profile', {
      method: 'PATCH',
      body: {
        full_name: document.getElementById('profFullName').value.trim(),
        phone: document.getElementById('profPhone').value.trim(),
        emergency_contact_name: document.getElementById('profEmergName').value.trim(),
        emergency_contact_phone: document.getElementById('profEmergPhone').value.trim(),
        discount_type: document.getElementById('profDiscountType').value,
        discount_id_ref: document.getElementById('profDiscountIdRef').value.trim(),
      },
    });
    currentUser = user;
    hydrateProfileForm(user);
    requestFareEstimate();
    showToast('Profile & discount settings saved!', 'success');
  } catch (err) {
    setInlineError(errEl, err.message);
  } finally {
    btn.disabled = false;
  }
});

async function refreshBookings() {
  try {
    const qs = currentUser?.role === 'superadmin' ? '?as=passenger' : '';
    const data = await apiRequest(`/api/v1/bookings${qs}`);
    allBookings = data.bookings || [];
    activeBooking =
      allBookings.find((b) => ['requested', 'accepted', 'arriving', 'in_progress'].includes(b.status)) ||
      null;
    renderOnlineDrivers(data.online_drivers || []);
    renderActiveTrip();
    renderHistory();
  } catch (err) {
    if (err.offline) {
      showToast('Offline — open Safety Vault for cached trip details.', 'warning');
    }
  }
}

// Confirm Booking
document.getElementById('confirmBookingBtn').addEventListener('click', async () => {
  setInlineError(bookingError, '');
  const btn = document.getElementById('confirmBookingBtn');
  btn.disabled = true;
  try {
    const body = {
      booking_type: bookingTypeSelect.value,
      scheduled_at: bookingTypeSelect.value === 'scheduled' ? scheduledAtInput.value : null,
      trip_type: tripTypeSelect.value,
      pickup_lat: pickupPoint.lat,
      pickup_lng: pickupPoint.lng,
      pickup_address: pickupInput.value.trim() || pickupPoint.address,
      dropoff_lat: dropoffPoint.lat,
      dropoff_lng: dropoffPoint.lng,
      dropoff_address: dropoffInput.value.trim() || dropoffPoint.address,
      payment_method: paymentSelect.value,
      gcash_ref_no: paymentSelect.value === 'gcash' ? gcashRefInput.value.trim() : null,
    };
    const res = await apiRequest('/api/v1/bookings', { method: 'POST', body });
    showToast(`Ride #${res.booking.id} requested! Locked fare: ${formatPhp(res.booking.total_fare)}`, 'success');
    await refreshBookings();
  } catch (err) {
    setInlineError(bookingError, err.message);
  } finally {
    btn.disabled = false;
  }
});

// Share Live Trip Link
document.getElementById('shareTripBtn').addEventListener('click', async () => {
  if (!activeBooking) return;
  const shareUrl = `${window.location.origin}/track/${activeBooking.share_token}`;
  try {
    await navigator.clipboard.writeText(shareUrl);
    showToast('Live trip link copied! Share it with family or friends.', 'success');
  } catch {
    showToast(`Share link: ${shareUrl}`, 'info', 7000);
  }
});

// Cancel Ride
document.getElementById('cancelTripBtn').addEventListener('click', async () => {
  if (!activeBooking) return;
  try {
    await apiRequest(`/api/v1/bookings/${activeBooking.id}/status`, {
      method: 'PATCH',
      body: { status: 'cancelled' },
    });
    showToast('Booking cancelled.', 'warning');
    await refreshBookings();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// SOS Emergency Flow
function openSosFlow() {
  setInlineError(document.getElementById('sosError'), '');
  openModal('sosModal');
}
document.getElementById('floatingSosBtn').addEventListener('click', openSosFlow);
document.getElementById('tripSosBtn').addEventListener('click', openSosFlow);

document.getElementById('confirmSosBtn').addEventListener('click', async () => {
  const errEl = document.getElementById('sosError');
  setInlineError(errEl, '');
  const btn = document.getElementById('confirmSosBtn');
  btn.disabled = true;

  let lat = activeBooking?.driver_lat ?? pickupPoint.lat;
  let lng = activeBooking?.driver_lng ?? pickupPoint.lng;
  if ('geolocation' in navigator) {
    try {
      const pos = await new Promise((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 2500 })
      );
      lat = pos.coords.latitude;
      lng = pos.coords.longitude;
    } catch {
      // Fallback
    }
  }

  try {
    await apiRequest('/api/v1/sos', {
      method: 'POST',
      body: {
        booking_id: activeBooking ? activeBooking.id : null,
        lat,
        lng,
        message: document.getElementById('sosMessage').value.trim(),
      },
    });
    closeModal('sosModal');
    showToast('SOS Alert sent to Digos LGU Operations and shared trip viewers!', 'error', 7000);
  } catch (err) {
    setInlineError(errEl, err.message);
  } finally {
    btn.disabled = false;
  }
});

// Complaint Modal
function openComplaintFlow(preselectId = null) {
  setInlineError(document.getElementById('complaintError'), '');
  if (preselectId) {
    document.getElementById('complaintBookingId').value = String(preselectId);
  }
  openModal('complaintModal');
}
document.getElementById('openComplaintModalBtn').addEventListener('click', () => openComplaintFlow());
document.getElementById('reportActiveBtn').addEventListener('click', () => openComplaintFlow(activeBooking?.id));

document.getElementById('complaintForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('complaintError');
  setInlineError(errEl, '');
  const btn = document.getElementById('submitComplaintBtn');
  btn.disabled = true;
  try {
    const bookingVal = document.getElementById('complaintBookingId').value;
    await apiRequest('/api/v1/complaints', {
      method: 'POST',
      body: {
        booking_id: bookingVal ? Number(bookingVal) : null,
        category: document.getElementById('complaintCategory').value,
        description: document.getElementById('complaintDesc').value.trim(),
      },
    });
    document.getElementById('complaintDesc').value = '';
    closeModal('complaintModal');
    showToast('Incident report submitted to Digos LGU Admin.', 'success');
  } catch (err) {
    setInlineError(errEl, err.message);
  } finally {
    btn.disabled = false;
  }
});

// Offline Safety Vault Modal
async function openSafetyVault() {
  const { activeTrip, hotlines } = await getCachedTripAndHotlines();
  const box = document.getElementById('vaultTripContent');
  if (activeTrip) {
    box.innerHTML = `
      <strong>Cached Trip #${activeTrip.id} (${escapeHtml(activeTrip.status)})</strong>
      <div class="small" style="margin-top:0.35rem;">
        <div><strong>Locked Fare:</strong> ${formatPhp(activeTrip.total_fare)} (${escapeHtml(activeTrip.payment_method)})</div>
        <div><strong>Driver:</strong> ${escapeHtml(activeTrip.driver_name || 'Pending assignment')}</div>
        <div><strong>TODA / Body #:</strong> ${escapeHtml(activeTrip.toda_name || '—')} &bull; ${escapeHtml(activeTrip.body_number || '—')}</div>
        <div><strong>MTOP / Plate:</strong> ${escapeHtml(activeTrip.mtop_number || '—')} &bull; ${escapeHtml(activeTrip.plate_number || '—')}</div>
        <div><strong>Route:</strong> ${escapeHtml(activeTrip.pickup_address)} → ${escapeHtml(activeTrip.dropoff_address)}</div>
      </div>
    `;
  } else {
    box.innerHTML = `<span class="muted small">No active trip currently cached. Book a ride to store driver &amp; fare details offline automatically.</span>`;
  }
  document.getElementById('vaultHotlinesBox').innerHTML = `<div class="hotline-list">
    ${hotlines
      .map(
        (h) =>
          `<div class="hotline-item"><strong>${escapeHtml(h.name)}</strong><span class="mono" style="color:var(--teal);font-weight:700;">${escapeHtml(h.number)}</span></div>`
      )
      .join('')}
  </div>`;
  openModal('vaultModal');
}
document.getElementById('openOfflineVaultBtn').addEventListener('click', openSafetyVault);
document.getElementById('bannerOpenVaultBtn').addEventListener('click', openSafetyVault);
document.getElementById('tripsOpenVaultBtn').addEventListener('click', openSafetyVault);
document.getElementById('profileVaultBtn').addEventListener('click', openSafetyVault);

async function doLogout() {
  await apiRequest('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
  window.location.href = '/';
}
document.getElementById('logoutBtn').addEventListener('click', doLogout);
document.getElementById('mobileLogoutBtn').addEventListener('click', doLogout);

async function bootstrap() {
  try {
    const { user } = await apiRequest('/api/v1/auth/me');
    if (user.role !== 'passenger' && user.role !== 'superadmin') {
      window.location.href = user.role === 'driver' ? '/driver' : '/admin';
      return;
    }
    currentUser = user;
    mountSuperadminSwitcher(user, '/passenger');
    hydrateProfileForm(user);

    renderLandmarkChips();
    updatePinsAndEstimate();
    await refreshBookings();

    connectSse({
      onStatusChange: (connected) => {
        document.getElementById('sseDot').classList.toggle('connected', connected);
      },
      onEvent: (evtName, payload) => {
        if (evtName === 'booking_updated' && payload.booking?.passenger_id === currentUser.id) {
          showToast(`Ride #${payload.booking.id} updated: ${payload.booking.status.replace('_', ' ')}`, 'success');
          refreshBookings();
        } else if (evtName === 'driver_location') {
          if (activeBooking && payload.booking_id === activeBooking.id) {
            updateAssignedDriverPin(payload.lat, payload.lng);
            if (payload.live_eta_minutes) {
              document.getElementById('activeEtaText').textContent = `${payload.live_eta_minutes} min (live)`;
            }
          }
          if (onlineDriverMarkers.has(payload.driver_id)) {
            onlineDriverMarkers.get(payload.driver_id).setLatLng([payload.lat, payload.lng]);
          }
        } else if (evtName === 'driver_status') {
          refreshBookings();
        } else if (evtName === 'fare_updated') {
          showToast(
            `Fare updated: Digos Fuel Tier is now ${payload.active_fuel_tier?.label || 'updated'}.`,
            'warning'
          );
          requestFareEstimate();
        }
      },
    });
  } catch (err) {
    if (err.offline) {
      openSafetyVault();
    } else {
      window.location.href = '/';
    }
  }
}

bootstrap();
