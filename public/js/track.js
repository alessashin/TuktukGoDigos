import { apiRequest, connectSse } from './api.js';
import { createDigosMap, fetchOsrmPolyline, makePinIcon } from './map.js';
import {
  escapeHtml,
  formatDateTime,
  formatPhp,
  initials,
  renderHotlinesHtml,
  showToast,
  statusBadge,
} from './ui.js';

const token = window.location.pathname.split('/').filter(Boolean).pop();
document.getElementById('trackHotlines').innerHTML = renderHotlinesHtml();

const map = createDigosMap('trackMap');
let pickupMarker = null;
let dropoffMarker = null;
let driverMarker = null;
let routeLine = null;
let trailLine = null;
let trailCoords = [];
let currentTrip = null;

function renderStepper(status) {
  const stages = [
    { key: 'accepted', label: 'Accepted' },
    { key: 'arriving', label: 'Arriving' },
    { key: 'in_progress', label: 'On Trip' },
    { key: 'completed', label: 'Arrived' },
  ];
  const order = ['requested', 'accepted', 'arriving', 'in_progress', 'completed'];
  const idx = order.indexOf(status);
  document.getElementById('trackStepper').innerHTML = stages
    .map((s, i) => {
      const stepRank = i + 1;
      const cls = idx > stepRank ? 'done' : idx === stepRank ? 'current' : '';
      return `<div class="step-item ${cls}">${s.label}</div>`;
    })
    .join('');
}

function renderTrip(trip, sosAlerts = []) {
  currentTrip = trip;
  document.getElementById('trackTitle').textContent = `Trip #${trip.id}`;
  document.getElementById('trackPassenger').textContent =
    `Commuter: ${trip.passenger_display_name} • Booked ${formatDateTime(trip.created_at)}`;
  document.getElementById('trackStatusBadge').innerHTML = statusBadge(trip.status);
  renderStepper(trip.status);

  document.getElementById('trackPickup').textContent = trip.pickup_address;
  document.getElementById('trackDropoff').textContent = trip.dropoff_address;
  document.getElementById('trackDist').textContent = `${Number(trip.distance_km).toFixed(2)} km`;
  document.getElementById('trackEta').textContent = `${trip.eta_minutes} min`;
  document.getElementById('trackFare').textContent = formatPhp(trip.total_fare);

  const activeSos = sosAlerts.find((s) => s.status === 'active');
  const sosBanner = document.getElementById('trackSosBanner');
  if (activeSos) {
    sosBanner.classList.remove('hidden');
    document.getElementById('trackSosMessage').textContent =
      `${activeSos.message} (${formatDateTime(activeSos.created_at)})`;
  } else {
    sosBanner.classList.add('hidden');
  }

  const driverBox = document.getElementById('trackDriverBox');
  if (trip.driver) {
    driverBox.innerHTML = `
      <div class="driver-identity">
        <div class="driver-avatar">${escapeHtml(initials(trip.driver.name))}</div>
        <div>
          <strong style="display:block;">${escapeHtml(trip.driver.name)}</strong>
          <div class="small muted">${escapeHtml(trip.driver.toda_name)}</div>
          <div class="small mono" style="margin-top:2px;">
            Body: <strong>${escapeHtml(trip.driver.body_number)}</strong> &bull;
            Plate: <strong>${escapeHtml(trip.driver.plate_number)}</strong><br/>
            MTOP: <strong>${escapeHtml(trip.driver.mtop_number)}</strong>
          </div>
        </div>
      </div>
    `;
    if (trip.driver.lat !== null && trip.driver.lng !== null) {
      updateDriverPin(trip.driver.lat, trip.driver.lng, trip.driver.last_ping_at);
    }
  } else {
    driverBox.innerHTML = `<span class="muted small">Waiting for a verified Digos driver to accept this ride...</span>`;
  }
}

function updateDriverPin(lat, lng, timestamp) {
  const L = window.L;
  if (!driverMarker) {
    driverMarker = L.marker([lat, lng], {
      icon: makePinIcon('driver', 'TG'),
    })
      .addTo(map)
      .bindPopup(`<strong>${escapeHtml(currentTrip?.driver?.body_number || 'Driver')}</strong>`);
  } else {
    driverMarker.setLatLng([lat, lng]);
  }
  trailCoords.push([lat, lng]);
  if (trailLine) {
    trailLine.setLatLngs(trailCoords);
  } else if (trailCoords.length > 1) {
    trailLine = L.polyline(trailCoords, {
      color: '#E36414',
      weight: 4,
      opacity: 0.85,
    }).addTo(map);
  }
  document.getElementById('trackLastPing').textContent =
    `Live GPS: ${lat.toFixed(5)}, ${lng.toFixed(5)} • ${formatDateTime(timestamp || new Date().toISOString())}`;
}

async function initTracker() {
  try {
    const data = await apiRequest(`/api/v1/bookings/share/${encodeURIComponent(token)}`);
    const { trip, trail, sos_alerts } = data;
    renderTrip(trip, sos_alerts);

    const L = window.L;
    pickupMarker = L.marker([trip.pickup_lat, trip.pickup_lng], {
      icon: makePinIcon('pickup', 'P'),
    })
      .addTo(map)
      .bindPopup(`<strong>Pickup:</strong> ${escapeHtml(trip.pickup_address)}`);

    dropoffMarker = L.marker([trip.dropoff_lat, trip.dropoff_lng], {
      icon: makePinIcon('dropoff', 'D'),
    })
      .addTo(map)
      .bindPopup(`<strong>Drop-off:</strong> ${escapeHtml(trip.dropoff_address)}`);

    const polyCoords = await fetchOsrmPolyline(
      [trip.pickup_lat, trip.pickup_lng],
      [trip.dropoff_lat, trip.dropoff_lng]
    );
    routeLine = L.polyline(polyCoords, {
      color: '#0F4C5C',
      weight: 5,
      opacity: 0.75,
      dashArray: '8 6',
    }).addTo(map);

    if (Array.isArray(trail) && trail.length) {
      trailCoords = trail.map((p) => [p.lat, p.lng]);
      trailLine = L.polyline(trailCoords, {
        color: '#E36414',
        weight: 4,
        opacity: 0.9,
      }).addTo(map);
      const last = trail[trail.length - 1];
      updateDriverPin(last.lat, last.lng, last.recorded_at);
    }

    const bounds = L.latLngBounds([
      [trip.pickup_lat, trip.pickup_lng],
      [trip.dropoff_lat, trip.dropoff_lng],
    ]);
    if (driverMarker) bounds.extend(driverMarker.getLatLng());
    map.fitBounds(bounds, { padding: [45, 45] });

    // Subscribe to live public SSE stream for this share_token
    connectSse({
      shareToken: token,
      onStatusChange: (connected) => {
        document.getElementById('sseDot').classList.toggle('connected', connected);
        document.getElementById('sseLabel').textContent = connected ? 'Live Tracking' : 'Reconnecting...';
      },
      onEvent: async (evtName, payload) => {
        if (evtName === 'driver_location' && payload.share_token === token) {
          updateDriverPin(payload.lat, payload.lng, payload.recorded_at);
          if (payload.live_eta_minutes) {
            document.getElementById('trackEta').textContent = `${payload.live_eta_minutes} min`;
          }
        } else if (evtName === 'booking_updated' && payload.booking?.share_token === token) {
          const fresh = await apiRequest(`/api/v1/bookings/share/${encodeURIComponent(token)}`);
          renderTrip(fresh.trip, fresh.sos_alerts);
          showToast(`Trip status updated: ${fresh.trip.status.replace('_', ' ')}`, 'info');
        } else if (evtName === 'sos_triggered' && payload.alert?.share_token === token) {
          const fresh = await apiRequest(`/api/v1/bookings/share/${encodeURIComponent(token)}`);
          renderTrip(fresh.trip, fresh.sos_alerts);
          showToast('SOS Emergency alert triggered on this ride!', 'error', 8000);
        } else if (evtName === 'sos_resolved') {
          const fresh = await apiRequest(`/api/v1/bookings/share/${encodeURIComponent(token)}`);
          renderTrip(fresh.trip, fresh.sos_alerts);
        }
      },
    });
  } catch (err) {
    document.getElementById('trackMain').classList.add('hidden');
    document.getElementById('trackErrorWrap').classList.remove('hidden');
    document.getElementById('trackErrorText').textContent = err.message;
  }
}

initTracker();
