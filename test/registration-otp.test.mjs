import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { RegistrationOtpService, OTP_SEND_RESPONSE } from '../dist/modules/platform-admin/registration/registration-otp.service.js';
import { RegistrationIpLimitService } from '../dist/modules/platform-admin/registration/registration-ip-limit.service.js';
import { fakeConfig, fakeEmails, table } from './helpers/registration-fakes.mjs';

function setup() {
  const otps = table();
  const tickets = table();
  const outbox = table();
  const tx = { $executeRaw: async () => 1, registrationEmailOtp: otps, registrationEmailTicket: tickets, emailOutbox: outbox };
  const prisma = { ...tx, $transaction: async (work) => work(tx) };
  const emails = fakeEmails();
  const hits = [];
  const ipLimit = { hit: async (ip, kind) => { hits.push([ip, kind]); } };
  const service = new RegistrationOtpService(prisma, emails, fakeConfig(), ipLimit);
  const codeOf = () => outbox.rows.at(-1).payload.setupTokenEncrypted.replace('sealed:', '');
  return { service, otps, tickets, outbox, emails, hits, codeOf, tx };
}

describe('registration email OTP', () => {
  it('stores only a hash and returns the same body whatever happens', async () => {
    const { service, otps, outbox, codeOf } = setup();
    const first = await service.sendOtp('Owner@Example.com', '1.1.1.1');
    const second = await service.sendOtp('owner@example.com', '1.1.1.1'); // inside the 60 s cooldown: nothing is sent
    assert.deepEqual(first, OTP_SEND_RESPONSE);
    assert.deepEqual(second, OTP_SEND_RESPONSE);
    assert.equal(otps.rows.length, 1);
    assert.equal(outbox.rows.length, 1);
    assert.match(otps.rows[0].codeHash, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(otps.rows[0]).includes(codeOf()), false, 'plain code is not stored');
    assert.equal(otps.rows[0].email, 'owner@example.com');
    assert.equal(outbox.rows[0].template, 'REGISTRATION_OTP');
    assert.equal(new Date(otps.rows[0].expiresAt) - new Date(otps.rows[0].createdAt) <= 10 * 60_000 + 1000, true);
  });

  it('allows at most 5 codes per hour per email and a new one only after 60 seconds', async () => {
    const { service, otps } = setup();
    for (let i = 0; i < 7; i += 1) {
      await service.sendOtp('limit@example.com', '2.2.2.2');
      otps.rows.at(-1).createdAt = new Date(Date.now() - 61_000 - i); // pretend the cooldown passed
    }
    assert.equal(otps.rows.length, 5);
  });

  it('counts every call against the IP limit (send and verify)', async () => {
    const { service, hits } = setup();
    await service.sendOtp('a@example.com', '3.3.3.3');
    await assert.rejects(() => service.verifyOtp('a@example.com', '000000', '3.3.3.3'));
    assert.deepEqual(hits, [['3.3.3.3', 'OTP_SEND'], ['3.3.3.3', 'OTP_VERIFY']]);
  });

  it('exchanges the right code for a one-use ticket stored as a hash', async () => {
    const { service, tickets, tx, codeOf } = setup();
    await service.sendOtp('ok@example.com');
    const { ticket } = await service.verifyOtp('ok@example.com', codeOf());
    assert.ok(ticket.length >= 43);
    assert.equal(tickets.rows[0].tokenHash, createHash('sha256').update(ticket).digest('hex'));
    assert.equal(JSON.stringify(tickets.rows).includes(ticket), false);
    assert.equal(await service.consumeTicket(tx, 'ok@example.com', ticket), true);
    assert.equal(await service.consumeTicket(tx, 'ok@example.com', ticket), false, 'one use only');
    await assert.rejects(() => service.verifyOtp('ok@example.com', codeOf()), (e) => e.getResponse().code === 'OTP_INVALID', 'code cannot be reused');
  });

  it('a ticket only works for the email it was issued to', async () => {
    const { service, tx, codeOf } = setup();
    await service.sendOtp('mine@example.com');
    const { ticket } = await service.verifyOtp('mine@example.com', codeOf());
    assert.equal(await service.consumeTicket(tx, 'other@example.com', ticket), false);
    assert.equal(await service.consumeTicket(tx, 'mine@example.com', ticket), true);
  });

  it('locks the code after 5 wrong tries, even for the right code afterwards', async () => {
    const { service, otps, codeOf } = setup();
    await service.sendOtp('lock@example.com');
    const right = codeOf();
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) await assert.rejects(() => service.verifyOtp('lock@example.com', wrong), (e) => e.getResponse().code === 'OTP_INVALID');
    assert.equal(otps.rows[0].attempts, 5);
    await assert.rejects(() => service.verifyOtp('lock@example.com', right), (e) => e.getResponse().code === 'OTP_INVALID');
  });

  it('rejects an expired code', async () => {
    const { service, otps, codeOf } = setup();
    await service.sendOtp('late@example.com');
    otps.rows[0].expiresAt = new Date(Date.now() - 1000);
    await assert.rejects(() => service.verifyOtp('late@example.com', codeOf()), (e) => e.getResponse().code === 'OTP_INVALID');
  });

  it('rejects an expired ticket', async () => {
    const { service, tickets, tx, codeOf } = setup();
    await service.sendOtp('old@example.com');
    const { ticket } = await service.verifyOtp('old@example.com', codeOf());
    tickets.rows[0].expiresAt = new Date(Date.now() - 1000);
    assert.equal(await service.consumeTicket(tx, 'old@example.com', ticket), false);
  });
});

describe('registration IP limit (counted in the database)', () => {
  function limiter(existing = 0) {
    const attempts = table(Array.from({ length: existing }, () => ({ id: 'x', ipAddress: '9.9.9.9', kind: 'SUBMIT', createdAt: new Date() })));
    const tx = { $executeRaw: async () => 1, registrationIpAttempt: attempts };
    return { service: new RegistrationIpLimitService({ ...tx, $transaction: async (work) => work(tx) }), attempts };
  }
  it('answers 429 once the hourly allowance is used', async () => {
    const { service, attempts } = limiter(4);
    await service.hit('9.9.9.9', 'SUBMIT');
    assert.equal(attempts.rows.length, 5);
    await assert.rejects(() => service.hit('9.9.9.9', 'SUBMIT'), (e) => e.getStatus() === 429 && e.getResponse().code === 'TOO_MANY_REQUESTS');
    assert.equal(attempts.rows.length, 5, 'a refused attempt is not recorded');
  });
  it('is per IP and per kind', async () => {
    const { service } = limiter(5);
    await service.hit('8.8.8.8', 'SUBMIT');
    await service.hit('9.9.9.9', 'OTP_SEND');
  });
});

describe('OTP send captcha', () => {
  it('verifies Turnstile before sending, with the request IP, and sends nothing when it fails', async () => {
    const { RegistrationIntakeController } = await import('../dist/modules/platform-admin/registration/registration-intake.controller.js');
    const calls = [];
    const sent = [];
    const otp = { sendOtp: async (email, ip) => { sent.push([email, ip]); return OTP_SEND_RESPONSE; } };
    let failing = false;
    const turnstile = { verify: async (token, ip) => { calls.push([token, ip]); if (failing) throw new Error('CAPTCHA_FAILED'); } };
    const controller = new RegistrationIntakeController({}, otp, turnstile);
    assert.equal(await controller.sendOtp({ email: 'a@example.com', turnstileToken: 'tok' }, { ip: '9.9.9.9' }), OTP_SEND_RESPONSE);
    assert.deepEqual(calls, [['tok', '9.9.9.9']]);
    failing = true;
    await assert.rejects(controller.sendOtp({ email: 'b@example.com' }, { ip: '9.9.9.9' }), /CAPTCHA_FAILED/);
    assert.equal(sent.length, 1);
  });
});
