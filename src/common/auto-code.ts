import { randomBytes } from 'node:crypto';

/**
 * Turns a display name into a code: "Size ly" -> "SIZE-LY", "Đường" -> "DUONG", "Topping" -> "TOPPING".
 * Keeps the meaning of well-known groups (reports still read TOPPING/TOPPINGS). Empty input → fallback.
 */
export function codeFromName(name: string, fallback: string, maxLength = 40): string {
  const ascii = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return ascii || fallback;
}

/** First of base, base-2, base-3, … that is not already taken (comparison is case-insensitive). */
export function uniqueCode(base: string, taken: Iterable<string>, maxLength = 50): string {
  const used = new Set([...taken].map((code) => code.toUpperCase()));
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, maxLength - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Random, readable code with a prefix, e.g. "CN-4F9A2C". */
export function randomCode(prefix: string, length = 6): string {
  return `${prefix}-${randomBytes(Math.ceil(length / 2)).toString('hex').toUpperCase().slice(0, length)}`;
}
