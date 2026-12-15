export function add(a, b) {
  return a + b;
}

export function sub(a, b) {
  return a - b;
}

export function mul(a, b) {
  return a * b;
}

export function clamp(value, min, max) {
  if (min > max) {
    throw new RangeError(`clamp min (${min}) must be <= max (${max})`);
  }
  return Math.min(max, Math.max(min, value));
}

export function mean(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new RangeError("mean requires a non-empty array");
  }
  const total = values.reduce((acc, n) => acc + n, 0);
  return total / values.length;
}
