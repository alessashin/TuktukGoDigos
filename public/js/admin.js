import { apiRequest, connectSse } from './api.js';
import { createDigosMap, makePinIcon } from './map.js';
import {
  escapeHtml,
  formatDateTime,
  formatPhp,
  mountSuperadminSwitcher,
  setInlineError,
  showToast,
  statusBadge,
} from './ui.js';

let overviewData = null;
const map = createDigosMap('adminMap', { zoom: 14 });
const mapLayerGroup = window.L.layerGroup().addTo(map);
const liveDriverMarkers = new Map();

// Tab Switching
function activateTab(tabKey) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabKey);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.id !== `tab-${tabKey}`);
  });
  if (tabKey === 'operations') {
    setTimeout(() => map.invalidateSize(), 120);
  }
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => activateTab(btn.dataset.tab));
});
document.getElementById('jumpToSosTabBtn').addEventListener('click', () => activateTab('safety'));

function renderKpis(data) {
  const k = data.kpis;
  document.getElementById('kpiActiveTrips').textContent = String(k.active_trips);
  document.getElementById('kpiOnlineDrivers').textContent = String(k.online_drivers);
  document.getElementById('kpiPendingDrivers').textContent = String(k.pending_drivers);
  document.getElementById('kpiActiveSos').textContent = String(k.active_sos);
  document.getElementById('kpiOpenComplaints').textContent = String(k.open_complaints);
  document.getElementById('kpiFuelTier').textContent = data.active_fuel_tier
    ? `${data.active_fuel_tier.label} (+${formatPhp(data.active_fuel_tier.surcharge_amount)})`
    : 'Normal';

  const activeSos = (data.sos_alerts || []).filter((s) => s.status === 'active');
  const urgentBar = document.getElementById('adminSosUrgentBar');
  if (activeSos.length > 0) {
    urgentBar.classList.remove('hidden');
    document.getElementById('adminSosUrgentTitle').textContent =
      `${activeSos.length} ACTIVE SOS EMERGENCY ALERT${activeSos.length > 1 ? 'S' : ''}`;
    document.getElementById('adminSosUrgentText').textContent =
      `Latest: ${activeSos[0].triggered_by_name} (${activeSos[0].triggered_by_phone}) — ${activeSos[0].message}`;
  } else {
    urgentBar.classList.add('hidden');
  }
}

function renderOperationsMapAndTrips(data) {
  const L = window.L;
  mapLayerGroup.clearLayers();
  liveDriverMarkers.clear();

  // Plot online drivers
  for (const d of data.drivers || []) {
    if (d.current_lat === null || d.current_lng === null) continue;
    if (!d.is_online && d.verification_status !== 'verified') continue;
    const marker = L.marker([d.current_lat, d.current_lng], {
      icon: makePinIcon(d.is_online ? 'driver' : 'pickup', d.body_number?.slice(-3) || 'TG'),
    })
      .addTo(mapLayerGroup)
      .bindPopup(
        `<strong>${escapeHtml(d.full_name)}</strong><br/>${escapeHtml(d.toda_name)}<br/>Body # ${escapeHtml(d.body_number)} (${d.is_online ? 'ONLINE' : 'Offline'})`
      );
    liveDriverMarkers.set(d.id, marker);
  }

  // Plot active trips lines & pickup/dropoff pins
  const activeTrips = data.active_trips || [];
  for (const t of activeTrips) {
    L.polyline(
      [
        [t.pickup_lat, t.pickup_lng],
        [t.dropoff_lat, t.dropoff_lng],
      ],
      { color: '#0F4C5C', weight: 3, dashArray: '6 6', opacity: 0.75 }
    ).addTo(mapLayerGroup);
    L.circleMarker([t.pickup_lat, t.pickup_lng], {
      radius: 6,
      color: '#0F4C5C',
      fillColor: '#0F4C5C',
      fillOpacity: 0.9,
    })
      .addTo(mapLayerGroup)
      .bindPopup(`Trip #${t.id} Pickup: ${escapeHtml(t.pickup_address)}`);
    L.circleMarker([t.dropoff_lat, t.dropoff_lng], {
      radius: 6,
      color: '#E36414',
      fillColor: '#E36414',
      fillOpacity: 0.9,
    })
      .addTo(mapLayerGroup)
      .bindPopup(`Trip #${t.id} Drop-off: ${escapeHtml(t.dropoff_address)}`);
  }

  // Plot active SOS pins
  for (const s of data.sos_alerts || []) {
    if (s.status !== 'active') continue;
    L.marker([s.lat, s.lng], { icon: makePinIcon('sos', 'SOS') })
      .addTo(mapLayerGroup)
      .bindPopup(
        `<strong style="color:#DC2626;">SOS #${s.id}</strong><br/>${escapeHtml(s.triggered_by_name)} (${escapeHtml(s.triggered_by_phone)})<br/>${escapeHtml(s.message)}`
      );
  }

  // Render active trips list
  document.getElementById('activeTripsCountBadge').textContent = `${activeTrips.length} active`;
  const listEl = document.getElementById('adminActiveTripsList');
  if (!activeTrips.length) {
    listEl.innerHTML = `<div class="muted small">No active trips right now. Completed trips total: ${data.kpis.completed_trips} (${formatPhp(data.kpis.completed_fare_volume_php)}).</div>`;
    return;
  }

  listEl.innerHTML = activeTrips
    .map(
      (b) => `
      <div class="list-item">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;">
          <strong>Trip #${b.id} &bull; ${formatPhp(b.total_fare)}</strong>
          ${statusBadge(b.status)}
        </div>
        <div class="small" style="margin-top:0.35rem;">
          <div><strong>Passenger:</strong> ${escapeHtml(b.passenger_name)} (${escapeHtml(b.passenger_discount_type)})</div>
          <div><strong>Driver:</strong> ${b.driver_name ? `${escapeHtml(b.driver_name)} (${escapeHtml(b.body_number)})` : 'Waiting for driver'}</div>
          <div class="muted">${escapeHtml(b.pickup_address)} → ${escapeHtml(b.dropoff_address)}</div>
        </div>
        <div style="margin-top:0.45rem;display:flex;gap:0.45rem;">
          <a href="/track/${b.share_token}" target="_blank" rel="noopener" class="btn btn-outline btn-sm">Watch Live Link</a>
        </div>
      </div>`
    )
    .join('');
}

function renderFaresTab(data) {
  const m = data.fare_matrix;
  const activeTier = data.active_fuel_tier;
  if (m) {
    document.getElementById('fmOrdinanceRef').value = m.ordinance_ref;
    document.getElementById('fmBaseFare').value = m.base_fare;
    document.getElementById('fmBaseKm').value = m.base_km;
    document.getElementById('fmSucceeding').value = m.succeeding_per_km;
    document.getElementById('fmSpecialMult').value = m.special_trip_multiplier;
    document.getElementById('fmEffectiveDate').value = String(m.effective_date || '').slice(0, 10);
  }

  const tierGrid = document.getElementById('fuelTierGrid');
  tierGrid.innerHTML = (data.fuel_tiers || [])
    .map(
      (t) => `
      <div class="fuel-tier-card ${t.is_active ? 'active' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:1.05rem;">${escapeHtml(t.label)} Fuel Tier</strong>
          ${t.is_active ? '<span class="badge badge-amber">Active</span>' : '<span class="badge badge-slate">Inactive</span>'}
        </div>
        <div class="muted small">
          Pump Price Band: ${t.max_gas_price >= 500 ? `> ₱${t.min_gas_price.toFixed(0)}/L` : `₱${t.min_gas_price.toFixed(0)} – ₱${t.max_gas_price.toFixed(0)}/L`}
        </div>
        <div style="font-size:1.35rem;font-weight:800;color:var(--teal);">
          +${formatPhp(t.surcharge_amount)} <span class="muted small" style="font-weight:500;">/ trip</span>
        </div>
        <button type="button" class="btn ${t.is_active ? 'btn-ghost' : 'btn-accent'} btn-sm activate-tier-btn" data-id="${t.id}" ${t.is_active ? 'disabled' : ''}>
          ${t.is_active ? 'Currently Active' : `Activate ${t.label} Tier`}
        </button>
      </div>`
    )
    .join('');

  tierGrid.querySelectorAll('.activate-tier-btn').forEach((btn) => {
    btn.addEventListener('click', () => activateFuelTier(Number(btn.dataset.id)));
  });

  // Render live 3.5 km sample preview
  if (m) {
    const sampleDist = 3.5;
    const extraKm = Math.max(0, sampleDist - Number(m.base_km));
    const surcharge = Number(activeTier?.surcharge_amount || 0);
    const regGross = Number(m.base_fare) + extraKm * Number(m.succeeding_per_km) + surcharge;
    const studentNet = regGross * 0.8;
    const specialNet = (Number(m.base_fare) + extraKm * Number(m.succeeding_per_km)) * Number(m.special_trip_multiplier) + surcharge;

    document.getElementById('farePreviewBox').innerHTML = `
      <div class="list-item">
        <div class="small muted">Regular Commuter (3.5 km)</div>
        <strong style="font-size:1.2rem;color:var(--teal);">${formatPhp(regGross)}</strong>
        <div class="small muted">Base ${formatPhp(m.base_fare)} + ${extraKm.toFixed(1)} km × ${formatPhp(m.succeeding_per_km)} + Fuel ${formatPhp(surcharge)}</div>
      </div>
      <div class="list-item">
        <div class="small muted">Student / Senior / PWD (20% Statutory Discount)</div>
        <strong style="font-size:1.2rem;color:var(--teal);">${formatPhp(studentNet)}</strong>
        <div class="small muted">Saves ${formatPhp(regGross - studentNet)} automatically server-side</div>
      </div>
      <div class="list-item">
        <div class="small muted">Special Trip (×${Number(m.special_trip_multiplier).toFixed(1)} multiplier)</div>
        <strong style="font-size:1.2rem;color:var(--amber-dark);">${formatPhp(specialNet)}</strong>
      </div>
    `;
  }
}

function renderDriversTable(data) {
  const tbody = document.getElementById('driversTableBody');
  const drivers = data.drivers || [];
  if (!drivers.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No drivers registered.</td></tr>`;
    return;
  }

  tbody.innerHTML = drivers
    .map(
      (d) => `
      <tr>
        <td>
          <strong>${escapeHtml(d.full_name)}</strong>
          <div class="muted small">${escapeHtml(d.phone)} &bull; ${escapeHtml(d.email)}</div>
        </td>
        <td>${escapeHtml(d.toda_name)}</td>
        <td class="mono small">
          Body: <strong>${escapeHtml(d.body_number)}</strong><br/>
          Plate: ${escapeHtml(d.plate_number)}<br/>
          MTOP: ${escapeHtml(d.mtop_number)}
        </td>
        <td>
          ${d.is_online ? '<span class="badge badge-teal">Online</span>' : '<span class="badge badge-slate">Offline</span>'}
        </td>
        <td>${statusBadge(d.verification_status)}</td>
        <td>
          <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
            ${d.verification_status !== 'verified' ? `<button type="button" class="btn btn-primary btn-sm verify-driver-btn" data-id="${d.id}" data-status="verified">Verify</button>` : ''}
            ${d.verification_status === 'pending' ? `<button type="button" class="btn btn-ghost btn-sm verify-driver-btn" data-id="${d.id}" data-status="rejected">Reject</button>` : ''}
            ${d.verification_status === 'verified' ? `<button type="button" class="btn btn-outline btn-sm verify-driver-btn" data-id="${d.id}" data-status="suspended">Suspend</button>` : ''}
          </div>
        </td>
      </tr>`
    )
    .join('');

  tbody.querySelectorAll('.verify-driver-btn').forEach((btn) => {
    btn.addEventListener('click', () => verifyDriver(Number(btn.dataset.id), btn.dataset.status));
  });
}

function renderSafetyTab(data) {
  const sosList = data.sos_alerts || [];
  const activeSosCount = sosList.filter((s) => s.status === 'active').length;
  document.getElementById('sosQueueCount').textContent = `${activeSosCount} active`;

  const sosBody = document.getElementById('sosTableBody');
  if (!sosList.length) {
    sosBody.innerHTML = `<tr><td colspan="6" class="muted">No SOS alerts recorded.</td></tr>`;
  } else {
    sosBody.innerHTML = sosList
      .map(
        (s) => `
        <tr style="${s.status === 'active' ? 'background:var(--sos-soft);' : ''}">
          <td><strong>SOS #${s.id}</strong><div class="muted small">${formatDateTime(s.created_at)}</div></td>
          <td>
            <strong>${escapeHtml(s.triggered_by_name)}</strong>
            <div class="muted small">${escapeHtml(s.triggered_by_phone)} (${escapeHtml(s.triggered_by_role)})</div>
          </td>
          <td class="small">
            ${s.booking_id ? `Trip #${s.booking_id}` : 'No linked trip'}
            ${s.body_number ? `<div class="mono">${escapeHtml(s.body_number)} (${escapeHtml(s.toda_name)})</div>` : ''}
          </td>
          <td class="small">
            <div class="mono">${Number(s.lat).toFixed(5)}, ${Number(s.lng).toFixed(5)}</div>
            <div>${escapeHtml(s.message)}</div>
          </td>
          <td>${statusBadge(s.status)}</td>
          <td>
            <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
              <button type="button" class="btn btn-outline btn-sm focus-sos-btn" data-lat="${s.lat}" data-lng="${s.lng}">Map</button>
              ${s.status === 'active' ? `<button type="button" class="btn btn-primary btn-sm resolve-sos-btn" data-id="${s.id}">Resolve</button>` : ''}
            </div>
          </td>
        </tr>`
      )
      .join('');

    sosBody.querySelectorAll('.focus-sos-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activateTab('operations');
        map.setView([Number(btn.dataset.lat), Number(btn.dataset.lng)], 17);
      });
    });
    sosBody.querySelectorAll('.resolve-sos-btn').forEach((btn) => {
      btn.addEventListener('click', () => resolveSos(Number(btn.dataset.id)));
    });
  }

  // Complaints
  const complaints = data.complaints || [];
  const openCount = complaints.filter((c) => ['open', 'investigating'].includes(c.status)).length;
  document.getElementById('complaintsQueueCount').textContent = `${openCount} open`;

  const compBody = document.getElementById('complaintsTableBody');
  if (!complaints.length) {
    compBody.innerHTML = `<tr><td colspan="6" class="muted">No passenger complaints or incident reports filed.</td></tr>`;
  } else {
    compBody.innerHTML = complaints
      .map(
        (c) => `
        <tr>
          <td><strong>#${c.id}</strong><div class="muted small">${formatDateTime(c.created_at)}</div></td>
          <td><strong>${escapeHtml(c.reporter_name)}</strong><div class="muted small">${escapeHtml(c.reporter_phone)}</div></td>
          <td class="small">
            <strong>${escapeHtml(c.category)}</strong>
            <div class="muted">${c.booking_id ? `Trip #${c.booking_id}` : 'General'} ${c.body_number ? `• ${escapeHtml(c.body_number)}` : ''}</div>
          </td>
          <td class="small">${escapeHtml(c.description)}</td>
          <td>${statusBadge(c.status)}</td>
          <td>
            <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
              ${c.status === 'open' ? `<button type="button" class="btn btn-outline btn-sm update-comp-btn" data-id="${c.id}" data-status="investigating">Investigate</button>` : ''}
              ${['open', 'investigating'].includes(c.status) ? `<button type="button" class="btn btn-primary btn-sm update-comp-btn" data-id="${c.id}" data-status="resolved">Resolve</button>` : ''}
            </div>
          </td>
        </tr>`
      )
      .join('');

    compBody.querySelectorAll('.update-comp-btn').forEach((btn) => {
      btn.addEventListener('click', () => resolveComplaint(Number(btn.dataset.id), btn.dataset.status));
    });
  }
}

function renderAuditLogs(logs) {
  const query = (document.getElementById('auditSearchInput').value || '').trim().toLowerCase();
  const filtered = (logs || []).filter((l) => {
    if (!query) return true;
    return (
      String(l.action || '').toLowerCase().includes(query) ||
      String(l.details_json || '').toLowerCase().includes(query) ||
      String(l.actor_name || '').toLowerCase().includes(query)
    );
  });

  const tbody = document.getElementById('auditTableBody');
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="muted">No audit entries match your filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map(
      (l) => `
      <tr>
        <td class="small mono">${formatDateTime(l.created_at)}</td>
        <td class="small">
          <strong>${escapeHtml(l.actor_name || 'System')}</strong>
          <div class="muted">${escapeHtml(l.actor_role || '')}</div>
        </td>
        <td><span class="badge badge-teal">${escapeHtml(l.action)}</span></td>
        <td class="mono small" style="max-width:440px;word-break:break-word;">${escapeHtml(l.details_json)}</td>
      </tr>`
    )
    .join('');
}

document.getElementById('auditSearchInput').addEventListener('input', () => {
  if (overviewData) renderAuditLogs(overviewData.audit_logs);
});

async function loadOverview() {
  try {
    const data = await apiRequest('/api/v1/admin/overview');
    overviewData = data;
    renderKpis(data);
    renderOperationsMapAndTrips(data);
    renderFaresTab(data);
    renderDriversTable(data);
    renderSafetyTab(data);
    renderAuditLogs(data.audit_logs);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Admin Actions
document.getElementById('fareMatrixForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('fareFormError');
  setInlineError(errEl, '');
  const btn = document.getElementById('saveFareMatrixBtn');
  btn.disabled = true;
  try {
    await apiRequest('/api/v1/admin/fares', {
      method: 'PUT',
      body: {
        ordinance_ref: document.getElementById('fmOrdinanceRef').value.trim(),
        base_fare: Number(document.getElementById('fmBaseFare').value),
        base_km: Number(document.getElementById('fmBaseKm').value),
        succeeding_per_km: Number(document.getElementById('fmSucceeding').value),
        special_trip_multiplier: Number(document.getElementById('fmSpecialMult').value),
        effective_date: document.getElementById('fmEffectiveDate').value,
      },
    });
    showToast('Digos City Ordinance Fare Matrix updated & published live!', 'success');
    await loadOverview();
  } catch (err) {
    setInlineError(errEl, err.message);
  } finally {
    btn.disabled = false;
  }
});

async function activateFuelTier(tierId) {
  try {
    const res = await apiRequest(`/api/v1/admin/fuel-tiers/${tierId}/activate`, {
      method: 'PUT',
    });
    showToast(
      `Activated ${res.active_fuel_tier.label} Fuel Tier (+${formatPhp(res.active_fuel_tier.surcharge_amount)}). Logged to Audit Trail.`,
      'success'
    );
    await loadOverview();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function verifyDriver(driverId, status) {
  try {
    await apiRequest(`/api/v1/admin/drivers/${driverId}/verify`, {
      method: 'PATCH',
      body: { verification_status: status },
    });
    showToast(`Driver #${driverId} status updated to ${status.toUpperCase()}.`, 'success');
    await loadOverview();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function resolveSos(sosId) {
  try {
    await apiRequest(`/api/v1/admin/sos/${sosId}/resolve`, { method: 'PATCH' });
    showToast(`SOS Alert #${sosId} marked resolved.`, 'success');
    await loadOverview();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function resolveComplaint(compId, status) {
  try {
    await apiRequest(`/api/v1/admin/complaints/${compId}/resolve`, {
      method: 'PATCH',
      body: { status, resolution_notes: `Updated to ${status} via LGU Admin Portal` },
    });
    showToast(`Complaint #${compId} marked as ${status}.`, 'success');
    await loadOverview();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

document.getElementById('refreshAdminBtn').addEventListener('click', loadOverview);
document.getElementById('logoutBtn').addEventListener('click', async () => {
  await apiRequest('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
  window.location.href = '/';
});

async function bootstrap() {
  try {
    const { user } = await apiRequest('/api/v1/auth/me');
    if (user.role !== 'admin' && user.role !== 'superadmin') {
      window.location.href = user.role === 'driver' ? '/driver' : '/passenger';
      return;
    }
    mountSuperadminSwitcher(user, '/admin');
    document.getElementById('adminUserPill').textContent = user.full_name;
    await loadOverview();

    connectSse({
      onStatusChange: (connected) => {
        document.getElementById('sseDot').classList.toggle('connected', connected);
      },
      onEvent: (evtName, payload) => {
        if (evtName === 'driver_location') {
          if (liveDriverMarkers.has(payload.driver_id)) {
            liveDriverMarkers.get(payload.driver_id).setLatLng([payload.lat, payload.lng]);
          } else {
            loadOverview();
          }
        } else if (evtName === 'sos_triggered') {
          showToast(
            `URGENT SOS from ${payload.alert?.triggered_by_name}: ${payload.alert?.message}`,
            'error',
            9000
          );
          loadOverview();
        } else if (
          [
            'booking_created',
            'booking_updated',
            'driver_status',
            'driver_registered',
            'driver_verified',
            'sos_resolved',
            'complaint_created',
            'complaint_updated',
            'fare_updated',
          ].includes(evtName)
        ) {
          loadOverview();
        }
      },
    });
  } catch {
    window.location.href = '/';
  }
}

bootstrap();
