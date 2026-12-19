import { apiRequest } from './api.js';
import { formatPhp, setInlineError, showToast } from './ui.js';
import { initPwaAndOfflineBanner } from './offline.js';

const tabLogin = document.getElementById('tabLogin');
const tabRegister = document.getElementById('tabRegister');
const loginForm = document.getElementById('loginForm');
const registerForm = document.getElementById('registerForm');
const authError = document.getElementById('authError');

const regRole = document.getElementById('regRole');
const regDiscountGroup = document.getElementById('regDiscountGroup');
const driverFields = document.getElementById('driverFields');
const regPhone = document.getElementById('regPhone');
const sendOtpBtn = document.getElementById('sendOtpBtn');
const otpVerifyBox = document.getElementById('otpVerifyBox');
const regOtpCode = document.getElementById('regOtpCode');
const verifyOtpBtn = document.getElementById('verifyOtpBtn');
const otpStatusBadge = document.getElementById('otpStatusBadge');

const alreadyLoggedInBox = document.getElementById('alreadyLoggedInBox');
const loggedInSummary = document.getElementById('loggedInSummary');
const continuePortalBtn = document.getElementById('continuePortalBtn');
const quickLogoutBtn = document.getElementById('quickLogoutBtn');

let otpVerifiedForPhone = null;

initPwaAndOfflineBanner(null);

function portalForRole(role) {
  if (role === 'superadmin') return '/superadmin';
  if (role === 'admin') return '/admin';
  if (role === 'driver') return '/driver';
  return '/passenger';
}

function normalizePhoneVal(v) {
  return String(v || '').replace(/[^\d+]/g, '').trim();
}

function switchTab(mode) {
  setInlineError(authError, '');
  const isLogin = mode === 'login';
  tabLogin.classList.toggle('active', isLogin);
  tabRegister.classList.toggle('active', !isLogin);
  tabLogin.setAttribute('aria-selected', String(isLogin));
  tabRegister.setAttribute('aria-selected', String(!isLogin));
  loginForm.classList.toggle('hidden', !isLogin);
  registerForm.classList.toggle('hidden', isLogin);
}

tabLogin.addEventListener('click', () => switchTab('login'));
tabRegister.addEventListener('click', () => switchTab('register'));

regRole.addEventListener('change', () => {
  const isDriver = regRole.value === 'driver';
  driverFields.classList.toggle('hidden', !isDriver);
  regDiscountGroup.classList.toggle('hidden', isDriver);
});

regPhone.addEventListener('input', () => {
  if (otpVerifiedForPhone && normalizePhoneVal(regPhone.value) !== otpVerifiedForPhone) {
    otpVerifiedForPhone = null;
    otpStatusBadge.className = 'badge badge-amber';
    otpStatusBadge.textContent = 'Re-verify Phone';
  }
});

// Simulated SMS OTP Send
sendOtpBtn.addEventListener('click', async () => {
  setInlineError(authError, '');
  const phone = regPhone.value.trim();
  if (!phone) {
    setInlineError(authError, 'Enter your mobile number first to receive a simulated SMS OTP.');
    return;
  }
  sendOtpBtn.disabled = true;
  try {
    const res = await apiRequest('/api/v1/auth/send-otp', {
      method: 'POST',
      body: { phone },
    });
    otpVerifyBox.classList.remove('hidden');
    otpStatusBadge.className = 'badge badge-amber';
    otpStatusBadge.textContent = 'Code Sent';
    regOtpCode.value = '';
    regOtpCode.focus();
    showToast(res.simulated_sms, 'warning', 10000);
  } catch (err) {
    setInlineError(authError, err.message);
  } finally {
    sendOtpBtn.disabled = false;
  }
});

// Simulated SMS OTP Verify
verifyOtpBtn.addEventListener('click', async () => {
  setInlineError(authError, '');
  const phone = regPhone.value.trim();
  const code = regOtpCode.value.trim();
  verifyOtpBtn.disabled = true;
  try {
    const res = await apiRequest('/api/v1/auth/verify-otp', {
      method: 'POST',
      body: { phone, code },
    });
    if (res.verified) {
      otpVerifiedForPhone = res.phone;
      otpStatusBadge.className = 'badge badge-teal';
      otpStatusBadge.textContent = 'Phone Verified';
      showToast('Mobile number verified via OTP!', 'success');
    }
  } catch (err) {
    setInlineError(authError, err.message);
  } finally {
    verifyOtpBtn.disabled = false;
  }
});

async function loadPublicOrdinance() {
  try {
    const data = await apiRequest('/api/v1/fares/active');
    const m = data.fare_matrix;
    const f = data.active_fuel_tier;
    if (m) {
      document.getElementById('ordRefText').textContent =
        `Digos City Ordinance Rate • Fuel Tier: ${f?.label || 'Normal'}`;
      document.getElementById('ordBaseFare').textContent = formatPhp(m.base_fare);
      document.getElementById('ordBaseKm').textContent = `for first ${Number(m.base_km).toFixed(1)} km`;
      document.getElementById('ordPerKm').textContent = `${formatPhp(m.succeeding_per_km)} / km`;
    }
    if (f) {
      document.getElementById('fuelTierBadge').textContent = `Fuel: ${f.label}`;
      document.getElementById('ordFuelSurcharge').textContent = `+ ${formatPhp(f.surcharge_amount)} fuel surcharge`;
      document.getElementById('activeFareHeaderPill').textContent =
        `Base ${formatPhp(m?.base_fare ?? 15)} • Fuel: ${f.label} (+${formatPhp(f.surcharge_amount)})`;
    }
  } catch {
    document.getElementById('activeFareHeaderPill').textContent = 'Digos City Mobility';
  }
}

async function checkExistingSession() {
  try {
    const { user } = await apiRequest('/api/v1/auth/me');
    if (user) {
      alreadyLoggedInBox.classList.remove('hidden');
      loggedInSummary.textContent = `${user.full_name} (${user.role.toUpperCase()})`;
      continuePortalBtn.href = portalForRole(user.role);
    }
  } catch {
    // Not signed in
  }
}

async function performLogin(email, password) {
  setInlineError(authError, '');
  const btn = document.getElementById('loginSubmitBtn');
  btn.disabled = true;
  try {
    const { user } = await apiRequest('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    showToast(`Welcome back, ${user.full_name}!`, 'success');
    window.location.href = portalForRole(user.role);
  } catch (err) {
    setInlineError(authError, err.message);
  } finally {
    btn.disabled = false;
  }
}

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('loginEmail').value.trim();
  const password = document.getElementById('loginPassword').value;
  await performLogin(email, password);
});

document.querySelectorAll('.demo-chip').forEach((chip) => {
  chip.addEventListener('click', async () => {
    const email = chip.dataset.email;
    const pass = chip.dataset.pass;
    document.getElementById('loginEmail').value = email;
    document.getElementById('loginPassword').value = pass;
    await performLogin(email, pass);
  });
});

registerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  setInlineError(authError, '');

  const phoneVal = regPhone.value.trim();
  if (!otpVerifiedForPhone || otpVerifiedForPhone !== normalizePhoneVal(phoneVal)) {
    setInlineError(authError, 'Please verify your mobile number using "Send OTP" and "Verify OTP" before registering.');
    otpVerifyBox.classList.remove('hidden');
    return;
  }

  const btn = document.getElementById('registerSubmitBtn');
  btn.disabled = true;
  try {
    const role = regRole.value;
    const payload = {
      role,
      full_name: document.getElementById('regName').value.trim(),
      phone: phoneVal,
      email: document.getElementById('regEmail').value.trim(),
      password: document.getElementById('regPassword').value,
      discount_type: role === 'passenger' ? document.getElementById('regDiscount').value : 'none',
    };
    if (role === 'driver') {
      payload.toda_name = document.getElementById('regToda').value.trim();
      payload.body_number = document.getElementById('regBody').value.trim();
      payload.plate_number = document.getElementById('regPlate').value.trim();
      payload.mtop_number = document.getElementById('regMtop').value.trim();
    }
    const { user } = await apiRequest('/api/v1/auth/register', {
      method: 'POST',
      body: payload,
    });
    showToast('Account created & phone verified!', 'success');
    window.location.href = portalForRole(user.role);
  } catch (err) {
    setInlineError(authError, err.message);
  } finally {
    btn.disabled = false;
  }
});

quickLogoutBtn.addEventListener('click', async () => {
  await apiRequest('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
  alreadyLoggedInBox.classList.add('hidden');
  showToast('Signed out.', 'info');
});

loadPublicOrdinance();
checkExistingSession();
