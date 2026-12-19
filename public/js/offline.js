import { DIGOS_HOTLINES } from './ui.js';

const DB_NAME = 'tuktukgo_offline_v1';
const DB_VERSION = 1;
const STORE_NAME = 'kv';

function openIdb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      return resolve(null);
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbSet(key, value) {
  try {
    const db = await openIdb();
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore storage quota errors
  }
}

export async function idbGet(key) {
  try {
    const db = await openIdb();
    if (!db) return null;
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function cacheActiveTripOffline(booking) {
  await idbSet('emergency_hotlines', DIGOS_HOTLINES);
  if (!booking) {
    await idbSet('active_trip', null);
    return;
  }
  await idbSet('active_trip', {
    id: booking.id,
    status: booking.status,
    pickup_address: booking.pickup_address,
    dropoff_address: booking.dropoff_address,
    distance_km: booking.distance_km,
    eta_minutes: booking.eta_minutes,
    total_fare: booking.total_fare,
    base_fare_applied: booking.base_fare_applied,
    distance_fare_applied: booking.distance_fare_applied,
    fuel_surcharge_applied: booking.fuel_surcharge_applied,
    discount_applied: booking.discount_applied,
    payment_method: booking.payment_method,
    share_token: booking.share_token,
    driver_name: booking.driver_name || null,
    toda_name: booking.toda_name || null,
    body_number: booking.body_number || null,
    plate_number: booking.plate_number || null,
    mtop_number: booking.mtop_number || null,
    cached_at: new Date().toISOString(),
  });
}

export async function getCachedTripAndHotlines() {
  const [activeTrip, hotlines] = await Promise.all([
    idbGet('active_trip'),
    idbGet('emergency_hotlines'),
  ]);
  return {
    activeTrip,
    hotlines: Array.isArray(hotlines) && hotlines.length ? hotlines : DIGOS_HOTLINES,
  };
}

export function initPwaAndOfflineBanner(bannerEl, onOfflineToggle) {
  // Always seed emergency hotlines in IndexedDB
  idbSet('emergency_hotlines', DIGOS_HOTLINES);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  function syncBanner() {
    const offline = !navigator.onLine;
    if (bannerEl) {
      bannerEl.classList.toggle('hidden', !offline);
    }
    onOfflineToggle?.(offline);
  }

  window.addEventListener('online', syncBanner);
  window.addEventListener('offline', syncBanner);
  syncBanner();
}
