/**
 * TuktukGo (DigosRide) — Server-Side Ordinance & Dynamic Fuel Fare Engine
 * All currency math is strictly rounded to 2 decimal places on the server.
 */

export const VALID_DISCOUNT_TYPES = new Set(['none', 'student', 'senior', 'pwd']);
export const STATUTORY_DISCOUNT_RATE = 0.20; // 20% PH Student / Senior Citizen / PWD discount

export function round2(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export function normalizeDiscountType(discountType) {
  const normalized = String(discountType || 'none').trim().toLowerCase();
  return VALID_DISCOUNT_TYPES.has(normalized) ? normalized : 'none';
}

export function normalizeTripType(tripType) {
  return String(tripType || 'regular').trim().toLowerCase() === 'special' ? 'special' : 'regular';
}

/**
 * Computes an itemized, locked fare breakdown from server-trusted parameters.
 */
export function computeFareBreakdown({
  distanceKm,
  fareMatrix,
  fuelTier,
  discountType = 'none',
  tripType = 'regular',
}) {
  if (!fareMatrix) {
    throw new Error('No active fare matrix configured.');
  }

  const safeDistanceKm = round2(Math.max(0.1, Number(distanceKm) || 0));
  const baseKm = round2(Math.max(0, Number(fareMatrix.base_km) || 0));
  const baseFare = round2(Math.max(0, Number(fareMatrix.base_fare) || 0));
  const succeedingPerKm = round2(Math.max(0, Number(fareMatrix.succeeding_per_km) || 0));
  const specialMultiplier = Math.max(1, Number(fareMatrix.special_trip_multiplier) || 1.5);

  const normalizedTrip = normalizeTripType(tripType);
  const normalizedDiscount = normalizeDiscountType(discountType);

  const extraKm = round2(Math.max(0, safeDistanceKm - baseKm));
  const distanceCharge = round2(extraKm * succeedingPerKm);

  const specialAdjustment =
    normalizedTrip === 'special'
      ? round2((baseFare + distanceCharge) * (specialMultiplier - 1))
      : 0;

  const baseFareApplied = round2(baseFare + specialAdjustment);
  const fuelSurchargeApplied = round2(
    fuelTier ? Math.max(0, Number(fuelTier.surcharge_amount) || 0) : 0
  );

  const grossSubtotal = round2(baseFareApplied + distanceCharge + fuelSurchargeApplied);
  const discountEligible = normalizedDiscount !== 'none';
  const discountApplied = discountEligible
    ? round2(grossSubtotal * STATUTORY_DISCOUNT_RATE)
    : 0;
  const totalFare = round2(Math.max(0, grossSubtotal - discountApplied));

  return {
    ordinance_ref: fareMatrix.ordinance_ref,
    fare_matrix_id: fareMatrix.id,
    effective_date: fareMatrix.effective_date,
    fuel_tier_id: fuelTier ? fuelTier.id : null,
    fuel_tier_label: fuelTier ? fuelTier.label : 'Normal',
    trip_type: normalizedTrip,
    discount_type: normalizedDiscount,
    discount_rate: discountEligible ? STATUTORY_DISCOUNT_RATE : 0,
    distance_km: safeDistanceKm,
    base_km: baseKm,
    extra_km: extraKm,
    succeeding_per_km: succeedingPerKm,
    special_multiplier: normalizedTrip === 'special' ? specialMultiplier : 1,
    base_fare: baseFare,
    special_adjustment: specialAdjustment,
    base_fare_applied: baseFareApplied,
    distance_fare_applied: distanceCharge,
    fuel_surcharge_applied: fuelSurchargeApplied,
    gross_subtotal: grossSubtotal,
    discount_applied: discountApplied,
    total_fare: totalFare,
    currency: 'PHP',
  };
}
