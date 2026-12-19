import { apiRequest, connectSse } from './api.js';
import {
  escapeHtml,
  formatDateTime,
  formatPhp,
  mountSuperadminSwitcher,
  showToast,
  statusBadge,
} from './ui.js';

async function loadSuperadminOverview() {
  try {
    const data = await apiRequest('/api/v1/superadmin/overview');
    const c = data.counts || {};
    document.getElementById('saOnlineDrivers').textContent = String(c.online_drivers ?? 0);
    document.getElementById('saActiveBookings').textContent = String(c.active_bookings ?? 0);
    document.getElementById('saOpenSos').textContent = String(c.open_sos_alerts ?? 0);
    document.getElementById('saComplaintsCount').textContent = String(c.recent_complaints ?? 0);
    document.getElementById('saFuelTier').textContent = data.active_fuel_tier
      ? `${data.active_fuel_tier.label} (+${formatPhp(data.active_fuel_tier.surcharge_amount)})`
      : 'Normal';

    // Active bookings list
    const bList = document.getElementById('saBookingsList');
    const bookings = data.active_bookings || [];
    if (!bookings.length) {
      bList.innerHTML = `<div class="muted small">No active bookings right now. Jump into Passenger View to book a live test ride.</div>`;
    } else {
      bList.innerHTML = bookings
        .map(
          (b) => `
          <div class="list-item">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;">
              <strong>Trip #${b.id} &bull; ${formatPhp(b.total_fare)}</strong>
              <div style="display:flex;gap:0.35rem;">
                <span class="badge badge-slate">${escapeHtml(b.payment_method.toUpperCase())}</span>
                ${statusBadge(b.status)}
              </div>
            </div>
            <div class="small" style="margin-top:0.35rem;">
              <div><strong>Passenger:</strong> ${escapeHtml(b.passenger_name)}</div>
              <div><strong>Driver:</strong> ${b.driver_name ? `${escapeHtml(b.driver_name)} (${escapeHtml(b.body_number)})` : 'Waiting for driver'}</div>
              <div class="muted">${escapeHtml(b.pickup_address)} → ${escapeHtml(b.dropoff_address)}</div>
            </div>
            <div style="margin-top:0.45rem;">
              <a href="/track/${b.share_token}" target="_blank" rel="noopener" class="btn btn-outline btn-sm">Open Public Tracker</a>
            </div>
          </div>`
        )
        .join('');
    }

    // Open SOS list
    const sosList = document.getElementById('saSosList');
    const openSos = data.open_sos_alerts || [];
    document.getElementById('saSosBadge').textContent = `${openSos.length} active`;
    if (!openSos.length) {
      sosList.innerHTML = `<div class="muted small">All clear — no open SOS alerts.</div>`;
    } else {
      sosList.innerHTML = openSos
        .map(
          (s) => `
          <div class="list-item" style="background:var(--sos-soft);border-color:rgba(220,38,38,0.3);">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong style="color:var(--sos-dark);">SOS #${s.id} • ${escapeHtml(s.triggered_by_name)}</strong>
              <span class="muted small">${formatDateTime(s.created_at)}</span>
            </div>
            <div class="small" style="margin-top:0.25rem;">${escapeHtml(s.message)}</div>
            <div class="small mono muted">${Number(s.lat).toFixed(5)}, ${Number(s.lng).toFixed(5)} • ${escapeHtml(s.triggered_by_phone)}</div>
          </div>`
        )
        .join('');
    }

    // Recent complaints list
    const compList = document.getElementById('saComplaintsList');
    const comps = data.recent_complaints || [];
    if (!comps.length) {
      compList.innerHTML = `<div class="muted small">No recent complaints filed.</div>`;
    } else {
      compList.innerHTML = comps
        .map(
          (comp) => `
          <div class="list-item">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:0.4rem;">
              <strong>#${comp.id} • ${escapeHtml(comp.category)}</strong>
              ${statusBadge(comp.status)}
            </div>
            <div class="small" style="margin-top:0.25rem;">${escapeHtml(comp.description)}</div>
            <div class="muted small" style="margin-top:0.2rem;">
              By ${escapeHtml(comp.reporter_name)} ${comp.body_number ? `• Driver ${escapeHtml(comp.body_number)}` : ''} • ${formatDateTime(comp.created_at)}
            </div>
          </div>`
        )
        .join('');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

document.getElementById('refreshSuperBtn').addEventListener('click', loadSuperadminOverview);
document.getElementById('logoutBtn').addEventListener('click', async () => {
  await apiRequest('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
  window.location.href = '/';
});

async function bootstrap() {
  try {
    const { user } = await apiRequest('/api/v1/auth/me');
    if (user.role !== 'superadmin') {
      window.location.href =
        user.role === 'admin' ? '/admin' : user.role === 'driver' ? '/driver' : '/passenger';
      return;
    }
    document.getElementById('superUserPill').textContent = user.full_name;
    mountSuperadminSwitcher(user, '/superadmin');
    await loadSuperadminOverview();

    connectSse({
      onStatusChange: (connected) => {
        document.getElementById('sseDot').classList.toggle('connected', connected);
      },
      onEvent: (evtName, payload) => {
        if (evtName === 'sos_triggered') {
          showToast(`URGENT SOS: ${payload.alert?.triggered_by_name}`, 'error', 7000);
        }
        if (evtName !== 'connected' && evtName !== 'driver_location') {
          loadSuperadminOverview();
        }
      },
    });
  } catch {
    window.location.href = '/';
  }
}

bootstrap();
