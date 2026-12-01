import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformAdminService } from '../dist/modules/platform-admin/platform-admin.service.js';

const future = new Date(Date.now() + 3_600_000);
const config = { get: (key) => ({ PLATFORM_PAYOS_CLIENT_ID: 'c', PLATFORM_PAYOS_API_KEY: 'k', PLATFORM_PAYOS_CHECKSUM_KEY: 's' })[key] };

function fixture({ checkoutStatus = 'PENDING', payos }) {
  const state = {
    checkout: { id: 'chk', applicationId: 'app', status: checkoutStatus, checkoutUrl: 'https://pay.payos.vn/x', paymentLinkId: 'link-1', providerOrderCode: '123', reviewReason: null, createdAt: new Date() },
    application: { id: 'app', status: 'APPROVED', activationExpiresAt: future, ownerUserId: null, representativeEmail: 'an@example.com' },
  };
  const prisma = {
    registrationApplication: {
      findUnique: async () => state.application,
      findUniqueOrThrow: async () => state.application,
    },
    registrationCheckout: {
      findFirst: async () => ({ ...state.checkout }),
      findUniqueOrThrow: async () => ({ ...state.checkout }),
    },
    emailOutbox: { findFirst: async () => ({ status: 'SENT' }) },
  };
  const payosCalls = [];
  const payosApi = {
    getPayment: async (_credentials, key) => {
      payosCalls.push(key);
      return payos();
    },
  };
  const service = new PlatformAdminService(prisma, {}, {}, config, payosApi, {});
  const completions = [];
  // Stand-in for the webhook completion: provisions the business and marks the checkout PAID.
  service.completePaidActivation = async (orderCode, amount) => {
    completions.push({ orderCode, amount });
    state.checkout.status = 'PAID';
    state.application = { ...state.application, status: 'ACTIVATED', ownerUserId: 'owner-user' };
    return true;
  };
  return { service, payosCalls, completions };
}

describe('Activation activates as soon as PayOS records the payment (no webhook wait)', () => {
  it('PayOS PAID → completes activation in the same status call and returns PAID', async () => {
    const f = fixture({ payos: () => ({ status: 'PAID', amount: 300000, amountPaid: 300000 }) });
    const result = await f.service.getActivationCheckout('token', 'chk');
    assert.deepEqual(f.payosCalls, ['link-1']);
    assert.deepEqual(f.completions, [{ orderCode: '123', amount: 300000 }]);
    assert.equal(result.status, 'PAID');
    assert.equal(result.emailStatus, 'SENT');
  });

  it('PayOS still PENDING → stays PENDING, no completion', async () => {
    const f = fixture({ payos: () => ({ status: 'PENDING', amount: 300000, amountPaid: 0 }) });
    const result = await f.service.getActivationCheckout('token', 'chk');
    assert.equal(result.status, 'PENDING');
    assert.equal(f.completions.length, 0);
  });

  it('money received but status not PAID (partial) → still hands over to the idempotent completion for review', async () => {
    const f = fixture({ payos: () => ({ status: 'PENDING', amount: 300000, amountPaid: 100000 }) });
    await f.service.getActivationCheckout('token', 'chk');
    assert.deepEqual(f.completions, [{ orderCode: '123', amount: 100000 }]);
  });

  it('asks PayOS at most once per 3 seconds per checkout', async () => {
    const f = fixture({ payos: () => ({ status: 'PENDING', amountPaid: 0 }) });
    await f.service.getActivationCheckout('token', 'chk');
    await f.service.getActivationCheckout('token', 'chk');
    assert.equal(f.payosCalls.length, 1);
  });

  it('PayOS error → keeps PENDING without failing the request', async () => {
    const f = fixture({ payos: () => { throw new Error('timeout'); } });
    const result = await f.service.getActivationCheckout('token', 'chk');
    assert.equal(result.status, 'PENDING');
    assert.equal(f.completions.length, 0);
  });

  it('already PAID → does not call PayOS', async () => {
    const f = fixture({ checkoutStatus: 'PAID', payos: () => ({ status: 'PAID' }) });
    const result = await f.service.getActivationCheckout('token', 'chk');
    assert.equal(result.status, 'PAID');
    assert.equal(f.payosCalls.length, 0);
  });
});
