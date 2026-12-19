/**
 * TuktukGo API & SSE Client Utilities
 */

export async function apiRequest(url, options = {}) {
  const fetchOpts = {
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    method: options.method || 'GET',
  };

  if (options.body !== undefined) {
    fetchOpts.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }

  let response;
  try {
    response = await fetch(url, fetchOpts);
  } catch {
    const err = new Error('Network unavailable. Check your connection.');
    err.offline = true;
    throw err;
  }

  let data = null;
  const ct = response.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const err = new Error(data?.error || `Request failed (${response.status})`);
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function connectSse({ shareToken = null, onEvent, onStatusChange }) {
  const url = shareToken
    ? `/api/v1/stream?share_token=${encodeURIComponent(shareToken)}`
    : '/api/v1/stream';

  let source = null;
  let closed = false;
  let reconnectTimer = null;

  const events = [
    'connected',
    'driver_location',
    'driver_status',
    'driver_registered',
    'driver_verified',
    'booking_created',
    'booking_updated',
    'fare_updated',
    'sos_triggered',
    'sos_resolved',
    'complaint_created',
    'complaint_updated',
  ];

  function open() {
    if (closed) return;
    source = new EventSource(url, { withCredentials: true });
    source.onopen = () => onStatusChange?.(true);

    for (const evtName of events) {
      source.addEventListener(evtName, (evt) => {
        try {
          const parsed = JSON.parse(evt.data);
          onEvent?.(evtName, parsed);
        } catch {
          onEvent?.(evtName, {});
        }
      });
    }

    source.onerror = () => {
      onStatusChange?.(false);
      source?.close();
      if (!closed) {
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(open, 3500);
      }
    };
  }

  open();

  return {
    close() {
      closed = true;
      clearTimeout(reconnectTimer);
      source?.close();
    },
  };
}
