/** Minimal in-memory Prisma stand-ins for the registration tests. */
let counter = 0;
export const uid = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

const matches = (row, where = {}) =>
  Object.entries(where).every(([key, condition]) => {
    const value = row[key];
    if (condition === null) return value == null;
    if (condition && typeof condition === 'object' && !(condition instanceof Date) && !Array.isArray(condition)) {
      // Every operator present must hold (e.g. gt + lte together for a window).
      if ('in' in condition && !condition.in.includes(value)) return false;
      if ('not' in condition && (condition.not === null ? value == null : value === condition.not)) return false;
      if ('gt' in condition && !(value > condition.gt)) return false;
      if ('gte' in condition && !(value >= condition.gte)) return false;
      if ('lt' in condition && !(value < condition.lt)) return false;
      if ('lte' in condition && !(value <= condition.lte)) return false;
      return true;
    }
    return value === condition;
  });

export function table(initial = []) {
  const rows = [...initial];
  const apply = (row, data) => {
    for (const [key, value] of Object.entries(data)) {
      row[key] = value && typeof value === 'object' && 'increment' in value ? (row[key] ?? 0) + value.increment : value;
    }
    return row;
  };
  return {
    rows,
    create: async ({ data }) => { const row = { id: uid(), createdAt: new Date(), ...stripNested(data) }; rows.push(row); return row; },
    findFirst: async ({ where, orderBy } = {}) => {
      let found = rows.filter((row) => matches(row, where));
      if (orderBy?.createdAt === 'desc') found = [...found].sort((a, b) => b.createdAt - a.createdAt);
      if (orderBy?.version === 'desc') found = [...found].sort((a, b) => b.version - a.version);
      return found[0] ?? null;
    },
    findUniqueOrThrow: async function ({ where }) { const row = rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)); if (!row) throw new Error('not found'); return row; },
    findMany: async ({ where, take } = {}) => rows.filter((row) => matches(row, where)).slice(0, take ?? undefined),
    findUnique: async ({ where }) => rows.find((row) => Object.entries(where).every(([k, v]) => row[k] === v)) ?? null,
    count: async ({ where } = {}) => rows.filter((row) => matches(row, where)).length,
    update: async ({ where, data }) => apply(rows.find((row) => row.id === where.id), data),
    updateMany: async ({ where, data }) => { const hit = rows.filter((row) => matches(row, where)); hit.forEach((row) => apply(row, data)); return { count: hit.length }; },
    deleteMany: async ({ where } = {}) => { const hit = rows.filter((row) => matches(row, where)); hit.forEach((row) => rows.splice(rows.indexOf(row), 1)); return { count: hit.length }; },
  };
}

function stripNested(data) {
  const copy = { ...data };
  for (const [key, value] of Object.entries(copy)) if (value && typeof value === 'object' && 'create' in value) delete copy[key];
  return copy;
}

export function fakeConfig(values = {}) {
  const all = { JWT_REFRESH_SECRET: 'test-refresh-secret-test-refresh-secret', API_PREFIX: 'api/v1', ...values };
  return { get: (key, fallback) => all[key] ?? fallback, getOrThrow: (key) => { if (!(key in all)) throw new Error(`missing ${key}`); return all[key]; } };
}

export function fakeEmails() {
  const sent = [];
  return {
    sent,
    sealSetupToken: (token) => `sealed:${token}`,
    deliver: async (id) => { sent.push(id); return 'SENT'; },
  };
}
