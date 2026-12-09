export function add(a, b) {
  return a + b;
}

export function multiply(a, b) {
  return a * b;
}

export function clamp(value, min, max) {
  if (min > max) {
    throw new RangeError(`Invalid clamp bounds: ${min} > ${max}`);
  }
  return Math.min(max, Math.max(min, value));
}

export const SENTINEL_FIXTURE_TOKEN = "E2E_MATH_FIXTURE_V1";
