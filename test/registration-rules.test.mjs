import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeTaxCode, taxCodeKeyFromStored, maskEmail } from '../dist/modules/platform-admin/registration/registration-rules.js';
import { detectKind } from '../dist/modules/platform-admin/registration/registration-documents.service.js';
import { emailRetryDue, RETRYABLE_REGISTRATION_TEMPLATES } from '../dist/modules/platform-admin/registration/registration-maintenance.worker.js';

describe('tax code normalisation by business type', () => {
  it('drops spaces and hyphens, keeps only digits', () => {
    assert.deepEqual(normalizeTaxCode(' 0312 345-678 ', 'ENTERPRISE'), { digits: '0312345678', key: '0312345678' });
    assert.deepEqual(normalizeTaxCode('0312345678-001', 'ENTERPRISE'), { digits: '0312345678001', key: '0312345678' });
  });
  it('ENTERPRISE accepts only 10 or 13 digits', () => {
    for (const bad of ['', '12345', '031234567', '012345678901', '03123456789', '03123A5678', '0312345678.001']) assert.equal(normalizeTaxCode(bad, 'ENTERPRISE'), null, bad);
    assert.notEqual(normalizeTaxCode('0312345678', 'ENTERPRISE'), null);
    assert.equal(normalizeTaxCode('012345678901', 'ENTERPRISE'), null, '12 digits is a personal id, not allowed for an enterprise');
  });
  it('HOUSEHOLD also accepts the 12-digit personal identification number', () => {
    assert.deepEqual(normalizeTaxCode('012345678901', 'HOUSEHOLD'), { digits: '012345678901', key: '012345678901' });
    assert.notEqual(normalizeTaxCode('0312345678', 'HOUSEHOLD'), null);
    assert.notEqual(normalizeTaxCode('0312345678-001', 'HOUSEHOLD'), null);
    assert.equal(normalizeTaxCode('01234567890', 'HOUSEHOLD'), null);
  });
  it('the trial key ignores the branch suffix, legacy codes use the same rule', () => {
    assert.equal(taxCodeKeyFromStored('0312345678-001'), '0312345678');
    assert.equal(taxCodeKeyFromStored('0312345678'), '0312345678');
    assert.equal(taxCodeKeyFromStored(null), null);
    assert.equal(taxCodeKeyFromStored('abc'), null);
  });
  it('masks the email shown on the tracking page', () => {
    assert.equal(maskEmail('owner@example.com'), 'o***@example.com');
  });
});

describe('file kind by magic bytes', () => {
  it('ignores names and declared types', () => {
    assert.equal(detectKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0])), 'jpeg');
    assert.equal(detectKind(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'png');
    assert.equal(detectKind(Buffer.from('%PDF-1.7\n')), 'pdf');
    assert.equal(detectKind(Buffer.from('<?php echo 1;')), null);
    assert.equal(detectKind(Buffer.from('GIF89a')), null);
    assert.equal(detectKind(Buffer.alloc(0)), null);
  });
});

describe('email retry schedule', () => {
  const base = new Date('2026-12-12T00:00:00Z');
  it('waits longer after every failure and stops after 5 attempts', () => {
    assert.equal(emailRetryDue(0, base, base.getTime() + 60_000), false);
    assert.equal(emailRetryDue(0, base, base.getTime() + 2 * 60_000), true);
    assert.equal(emailRetryDue(1, base, base.getTime() + 4 * 60_000), false);
    assert.equal(emailRetryDue(1, base, base.getTime() + 5 * 60_000), true);
    assert.equal(emailRetryDue(3, base, base.getTime() + 59 * 60_000), false);
    assert.equal(emailRetryDue(3, base, base.getTime() + 60 * 60_000), true);
    assert.equal(emailRetryDue(5, base, base.getTime() + 10 * 24 * 3_600_000), false);
  });
  it('retries only registration mails; the retired OTP template is never re-sent', () => {
    assert.equal(RETRYABLE_REGISTRATION_TEMPLATES.includes('REGISTRATION_OTP'), false);
    for (const template of ['REGISTRATION_ACTIVATION', 'OWNER_ACCOUNT_CREATED', 'REGISTRATION_SUBMITTED', 'REGISTRATION_NEEDS_INFO', 'REGISTRATION_CANCELLED', 'REGISTRATION_EXPIRED'])
      assert.ok(RETRYABLE_REGISTRATION_TEMPLATES.includes(template), template);
  });
});
