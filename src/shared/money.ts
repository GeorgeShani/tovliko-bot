/**
 * Parse a human amount such as "50" or "49.90" into minor units (assumes
 * two decimal places). Returns undefined for anything else.
 */
export function parseMajorToMinor(input: string): number | undefined {
  const match = /^(\d{1,7})(?:[.,](\d{1,2}))?$/.exec(input.trim());
  if (!match) return undefined;
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? '').padEnd(2, '0') || '0');
  return whole * 100 + fraction;
}

export function formatMinor(minor: number): string {
  const whole = Math.floor(minor / 100);
  const fraction = minor % 100;
  return fraction === 0 ? String(whole) : `${whole}.${String(fraction).padStart(2, '0')}`;
}

export function formatBudget(minMinor: number, maxMinor: number, currency: string): string {
  return `${formatMinor(minMinor)}–${formatMinor(maxMinor)} ${currency}`;
}
