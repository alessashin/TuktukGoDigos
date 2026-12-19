import { round2 } from './fare.js';

export const DIGOS_CENTER = { lat: 6.7495, lng: 125.3572 };

// Generous bounding box covering Digos City and immediate Davao del Sur vicinity
export const DIGOS_BOUNDS = {
  minLat: 6.40,
  maxLat: 7.15,
  minLng: 125.00,
  maxLng: 125.75,
};

export function isValidCoordinate(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  return (
    Number.isFinite(la) &&
    Number.isFinite(ln) &&
    la >= -90 &&
    la <= 90 &&
    ln >= -180 &&
    ln <= 180
  );
}

export function isWithinDigosServiceArea(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  return (
    isValidCoordinate(la, ln) &&
    la >= DIGOS_BOUNDS.minLat &&
    la <= DIGOS_BOUNDS.maxLat &&
    ln >= DIGOS_BOUNDS.minLng &&
    ln <= DIGOS_BOUNDS.maxLng
  );
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLng = toRad(Number(lng2) - Number(lng1));
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(Number(lat1))) *
      Math.cos(toRad(Number(lat2))) *
      Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function interpolateLine(lat1, lng1, lat2, lng2, steps = 12) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    pts.push([
      Number((lat1 + (lat2 - lat1) * t).toFixed(6)),
      Number((lng1 + (lng2 - lng1) * t).toFixed(6)),
    ]);
  }
  return pts;
}

/**
 * Computes road-snapped route geometry, distance (km), and tricycle/pedicab ETA (minutes)
 * using free OSRM routing, with an automatic road-factor Haversine fallback.
 */
export async function computeRoute(pickupLat, pickupLng, dropoffLat, dropoffLng) {
  const pLat = Number(pickupLat);
  const pLng = Number(pickupLng);
  const dLat = Number(dropoffLat);
  const dLng = Number(dropoffLng);

  if (!isValidCoordinate(pLat, pLng) || !isValidCoordinate(dLat, dLng)) {
    throw new Error('Invalid pickup or drop-off coordinates.');
  }

  const straightKm = haversineKm(pLat, pLng, dLat, dLng);

  // Try free OSRM driving router with a 3-second timeout
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const url =
      `https://router.project-osrm.org/route/v1/driving/` +
      `${pLng},${pLat};${dLng},${dLat}?overview=full&geometries=geojson`;
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'TuktukGo-DigosRide/1.0' },
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data?.code === 'Ok' && Array.isArray(data.routes) && data.routes.length > 0) {
        const route = data.routes[0];
        const distanceKm = round2(Math.max(0.2, (Number(route.distance) || 0) / 1000));
        // Tricycle/pedicab average urban speed in Digos ~ 18-20 km/h
        const osrmMinutes = (Number(route.duration) || 0) / 60;
        const tricycleMinutes = (distanceKm / 18) * 60;
        const etaMinutes = Math.max(2, Math.ceil(Math.max(osrmMinutes, tricycleMinutes)));
        const coordinates = Array.isArray(route.geometry?.coordinates)
          ? route.geometry.coordinates.map(([lng, lat]) => [lat, lng])
          : interpolateLine(pLat, pLng, dLat, dLng);

        return {
          distance_km: distanceKm,
          eta_minutes: etaMinutes,
          coordinates,
          source: 'osrm',
        };
      }
    }
  } catch {
    // Graceful fallback below
  } finally {
    clearTimeout(timer);
  }

  // Fallback: road-adjusted Haversine distance (1.25x urban grid factor)
  const fallbackKm = round2(Math.max(0.25, straightKm * 1.25));
  const fallbackEta = Math.max(2, Math.ceil((fallbackKm / 18) * 60));
  return {
    distance_km: fallbackKm,
    eta_minutes: fallbackEta,
    coordinates: interpolateLine(pLat, pLng, dLat, dLng),
    source: 'fallback',
  };
}
