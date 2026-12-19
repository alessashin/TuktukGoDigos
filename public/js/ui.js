/**
 * TuktukGo UI Helpers: Toasts, Formatting, Digos Landmarks, Emergency Hotlines
 */

export const DIGOS_CENTER = [6.7495, 125.3572];

export const DIGOS_LANDMARKS = [
  { name: 'Digos City Hall / Rizal Park', lat: 6.7495, lng: 125.3572 },
  { name: 'UM Digos College (Roxas Ext.)', lat: 6.7536, lng: 125.3519 },
  { name: 'Digos Public Market', lat: 6.7471, lng: 125.3543 },
  { name: 'Gaisano Grand Mall Digos', lat: 6.7574, lng: 125.3528 },
  { name: 'Digos City Overland Terminal', lat: 6.7609, lng: 125.3511 },
  { name: 'Davao del Sur Provincial Hospital', lat: 6.7443, lng: 125.3496 },
  { name: 'Cor Jesu College', lat: 6.7484, lng: 125.3596 },
  { name: 'Barangay Aplaya Coastal Rd', lat: 6.7372, lng: 125.3679 },
];

export const DIGOS_HOTLINES = [
  { name: 'Digos City CDRRMO Rescue 911', number: '(082) 553-8911 / 0917-708-9110' },
  { name: 'Digos City Police Station (PNP)', number: '(082) 553-2244 / 0998-598-7022' },
  { name: 'Bureau of Fire Protection (BFP Digos)', number: '(082) 553-2441' },
  { name: 'Davao del Sur Provincial Hospital', number: '(082) 553-2726' },
  { name: 'Digos City Transport & Franchising Desk', number: '(082) 553-2001' },
];

export function formatPhp(amount) {
  const num = Number(amount) || 0;
  return `₱${num.toFixed(2)}`;
}

export function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-PH', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function statusBadge(status) {
  const map = {
    requested: ['badge-amber', 'Requested'],
    accepted: ['badge-teal', 'Accepted'],
    arriving: ['badge-amber', 'Arriving'],
    in_progress: ['badge-teal', 'In Progress'],
    completed: ['badge-slate', 'Completed'],
    cancelled: ['badge-slate', 'Cancelled'],
    verified: ['badge-teal', 'Verified'],
    pending: ['badge-amber', 'Pending'],
    rejected: ['badge-sos', 'Rejected'],
    suspended: ['badge-sos', 'Suspended'],
    active: ['badge-sos', 'Active SOS'],
    resolved: ['badge-teal', 'Resolved'],
    open: ['badge-amber', 'Open'],
    investigating: ['badge-teal', 'Investigating'],
    dismissed: ['badge-slate', 'Dismissed'],
  };
  const [cls, label] = map[status] || ['badge-slate', status || 'Unknown'];
  return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
}

export function initials(name) {
  const parts = String(name || 'TG').trim().split(/\s+/);
  return parts.slice(0, 2).map((p) => p[0]?.toUpperCase() || '').join('') || 'TG';
}

function getToastContainer() {
  let el = document.getElementById('toastContainer');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toastContainer';
    el.className = 'toast-container';
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  return el;
}

export function showToast(message, type = 'info', durationMs = 4200) {
  const container = getToastContainer();
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <button type="button" style="background:none;border:none;color:#fff;cursor:pointer;font-weight:800;padding:0 2px;" aria-label="Close">×</button>
  `;
  const remove = () => toast.remove();
  toast.querySelector('button').addEventListener('click', remove);
  container.appendChild(toast);
  if (durationMs > 0) {
    setTimeout(remove, durationMs);
  }
}

export function setInlineError(el, message) {
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.classList.add('hidden');
  } else {
    el.textContent = message;
    el.classList.remove('hidden');
  }
}

export function renderHotlinesHtml() {
  return `<div class="hotline-list">
    ${DIGOS_HOTLINES.map(
      (h) => `
      <div class="hotline-item">
        <strong>${escapeHtml(h.name)}</strong>
        <span class="mono" style="color:var(--teal);font-weight:700;">${escapeHtml(h.number)}</span>
      </div>`
    ).join('')}
  </div>`;
}

/**
 * Renders a crisp SVG placeholder QR code for GCash manual payment verification.
 */
export function renderGcashQrSvg(seedText = 'TUKTUKGO-GCASH') {
  let hash = 0;
  for (let i = 0; i < seedText.length; i++) {
    hash = (hash * 31 + seedText.charCodeAt(i)) >>> 0;
  }
  const rects = [];
  const size = 9;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inCorner =
        (x < 3 && y < 3) || (x >= size - 3 && y < 3) || (x < 3 && y >= size - 3);
      if (inCorner) continue;
      const bit = ((hash >> ((x + y * size) % 24)) ^ (x * 7 + y * 13)) & 1;
      if (bit) {
        rects.push(`<rect x="${x * 8 + 4}" y="${y * 8 + 4}" width="6.5" height="6.5" rx="1" fill="#0F4C5C"/>`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" width="78" height="78" aria-label="GCash QR">
    <rect width="80" height="80" fill="#FFFFFF"/>
    <rect x="4" y="4" width="20" height="20" rx="2" fill="none" stroke="#0F4C5C" stroke-width="3"/>
    <rect x="10" y="10" width="8" height="8" fill="#E36414"/>
    <rect x="56" y="4" width="20" height="20" rx="2" fill="none" stroke="#0F4C5C" stroke-width="3"/>
    <rect x="62" y="10" width="8" height="8" fill="#0F4C5C"/>
    <rect x="4" y="56" width="20" height="20" rx="2" fill="none" stroke="#0F4C5C" stroke-width="3"/>
    <rect x="10" y="62" width="8" height="8" fill="#0F4C5C"/>
    ${rects.join('')}
  </svg>`;
}

/**
 * Mounts the floating Role-Preview Switcher Bar ONLY for superadmin accounts.
 */
export function mountSuperadminSwitcher(user, currentPath) {
  if (!user || user.role !== 'superadmin') return;
  if (document.getElementById('superadminRoleBar')) return;

  const bar = document.createElement('nav');
  bar.id = 'superadminRoleBar';
  bar.className = 'superadmin-bar';
  bar.setAttribute('aria-label', 'Superadmin Role Switcher');

  const links = [
    { href: '/superadmin', label: 'Superadmin' },
    { href: '/admin', label: 'Admin' },
    { href: '/driver', label: 'Driver' },
    { href: '/passenger', label: 'Passenger' },
  ];

  bar.innerHTML =
    `<span class="superadmin-bar-label">Preview</span>` +
    links
      .map(
        (l) =>
          `<a href="${l.href}" class="${currentPath === l.href ? 'active' : ''}">${l.label}</a>`
      )
      .join('');

  document.body.appendChild(bar);
}
