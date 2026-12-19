import { DIGOS_CENTER } from './ui.js';

export function createDigosMap(containerId, { center = DIGOS_CENTER, zoom = 15 } = {}) {
  const L = window.L;
  const map = L.map(containerId, {
    zoomControl: true,
    scrollWheelZoom: true,
  }).setView(center, zoom);

  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors | Digos City',
  }).addTo(map);

  return map;
}

export function makePinIcon(type, label) {
  const L = window.L;
  const cls =
    type === 'pickup'
      ? 'tg-pin tg-pin-pickup'
      : type === 'dropoff'
        ? 'tg-pin tg-pin-dropoff'
        : type === 'sos'
          ? 'tg-pin tg-pin-sos'
          : 'tg-pin tg-pin-driver';
  return L.divIcon({
    className: '',
    html: `<div class="${cls}">${label}</div>`,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
    popupAnchor: [0, -18],
  });
}

export async function fetchOsrmPolyline(pickup, dropoff) {
  const [pLat, pLng] = pickup;
  const [dLat, dLng] = dropoff;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const url =
      `https://router.project-osrm.org/route/v1/driving/` +
      `${pLng},${pLat};${dLng},${dLat}?overview=full&geometries=geojson`;
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data?.code === 'Ok' && data.routes?.[0]?.geometry?.coordinates?.length) {
        return data.routes[0].geometry.coordinates.map(([lng, lat]) => [lat, lng]);
      }
    }
  } catch {
    // Fallback to straight line
  }
  return [
    [pLat, pLng],
    [dLat, dLng],
  ];
}

export function haversineKmClient(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
