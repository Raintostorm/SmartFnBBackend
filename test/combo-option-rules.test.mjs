import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Prisma } from '../dist/generated/prisma/client.js';
import { CombosService } from '../dist/modules/menu/combos.service.js';
import {
  applyOptionRules,
  legacyFixedSizeCode,
  normalizeOptionRules,
  parseOptionRules,
} from '../dist/modules/menu/combo-option-rules.js';

const size = { id: 'g-size', code: 'SIZE', isActive: true, minSelections: 1, options: [{ id: 's-m', code: 'M', isActive: true }, { id: 's-l', code: 'L', isActive: true }] };
const sugar = { id: 'g-sugar', code: 'DUONG', isActive: true, minSelections: 0, options: [{ id: 'd-50', code: '50', isActive: true }, { id: 'd-0', code: '0', isActive: true }] };
const topping = { id: 'g-top', code: 'TOPPING', isActive: true, minSelections: 0, options: [{ id: 't-pearl', code: 'TRAN-CHAU', isActive: true }] };

describe('Combo rules apply to every option group, not only size', () => {
  it('saves FIXED and BLOCKED rules that exist on every item of the component', () => {
    const rules = normalizeOptionRules(
      { optionRules: [{ groupCode: 'duong', mode: 'FIXED', optionCode: '50' }, { groupCode: 'TOPPING', mode: 'BLOCKED' }] },
      [[size, sugar, topping], [sugar, topping]],
    );
    assert.deepEqual(rules, [{ groupCode: 'DUONG', mode: 'FIXED', optionCode: '50' }, { groupCode: 'TOPPING', mode: 'BLOCKED' }]);
    assert.equal(legacyFixedSizeCode(rules), null);
  });

  it('refuses a group missing on one item, a missing option, a duplicated group and blocking a required group', () => {
    assert.throws(() => normalizeOptionRules({ optionRules: [{ groupCode: 'SIZE', mode: 'FIXED', optionCode: 'M' }] }, [[size], [sugar]]), /mọi món/);
    assert.throws(() => normalizeOptionRules({ optionRules: [{ groupCode: 'SIZE', mode: 'FIXED', optionCode: 'XL' }] }, [[size]]), /mọi món/);
    assert.throws(() => normalizeOptionRules({ optionRules: [{ groupCode: 'SIZE', mode: 'FIXED', optionCode: 'M' }, { groupCode: 'size', mode: 'BLOCKED' }] }, [[size]]), /hai quy tắc/);
    assert.throws(() => normalizeOptionRules({ optionRules: [{ groupCode: 'SIZE', mode: 'BLOCKED' }] }, [[size]]), /bắt buộc/);
  });

  it('older apps sending only fixedSizeCode still work, on a size group with any SIZE* code', () => {
    const sizeCup = { ...size, code: 'SIZE-LY' };
    const rules = normalizeOptionRules({ fixedSizeCode: 'L' }, [[sizeCup]]);
    assert.deepEqual(rules, [{ groupCode: 'SIZE-LY', mode: 'FIXED', optionCode: 'L' }]);
    assert.equal(legacyFixedSizeCode(rules), 'L');
    assert.deepEqual(parseOptionRules([{ groupCode: 'X', mode: 'BAD' }, null, ...rules]), rules);
  });

  it('at sale: fixed option is added, other options in that group and blocked groups are refused', () => {
    const rules = [{ groupCode: 'SIZE', mode: 'FIXED', optionCode: 'M' }, { groupCode: 'TOPPING', mode: 'BLOCKED' }];
    assert.deepEqual(applyOptionRules(rules, [size, sugar, topping], ['d-0']), { optionIds: ['d-0', 's-m'], fixedIds: ['s-m'] });
    assert.throws(() => applyOptionRules(rules, [size, sugar, topping], ['s-l']));
    assert.throws(() => applyOptionRules(rules, [size, sugar, topping], ['t-pearl']));
  });
});

describe('Combo price with rules', () => {
  const row = {
    isEnabled: true, isAvailable: true, priceOverride: null,
    combo: {
      id: 'combo', name: 'Sáng', price: new Prisma.Decimal(40000), isActive: true, deletedAt: null,
      components: [
        { id: 'bread', name: 'Bánh', type: 'FIXED', quantity: 1, optionRules: [], choices: [{ menuItemId: 'bread', surcharge: new Prisma.Decimal(0), isDefault: true }] },
        { id: 'drink', name: 'Nước', type: 'FIXED', quantity: 2, optionRules: [{ groupCode: 'SIZE', mode: 'FIXED', optionCode: 'L' }], choices: [{ menuItemId: 'tea', surcharge: new Prisma.Decimal(0), isDefault: true }] },
      ],
    },
  };
  const tx = { branchCombo: { findUnique: async () => row }, menuOptionGroup: { findMany: async () => [size, sugar] } };
  const deltas = { 's-l': 10000, 'd-50': 3000 };
  const priceItem = async (dto) => {
    const options = dto.optionIds.map((id) => ({ id, priceDelta: String(deltas[id] ?? 0) }));
    return { itemName: dto.menuItemId, basePrice: new Prisma.Decimal(30000), unitPrice: new Prisma.Decimal(30000 + options.reduce((s, o) => s + Number(o.priceDelta), 0)), selectedOptions: options };
  };

  it('fixed option is included in the combo price; options the customer picks are still charged', async () => {
    const result = await new CombosService({}, {}, {}).price(tx, 'branch', { comboId: 'combo', quantity: 1, components: [{ componentId: 'drink', optionIds: ['d-50'] }] }, priceItem);
    assert.equal(result.unitPrice.toString(), String(40000 + 3000 * 2));
    const drink = result.children.find((c) => c.componentId === 'drink');
    assert.deepEqual(drink.selectedOptions.find((o) => o.id === 's-l'), { id: 's-l', priceDelta: '0', fixedInCombo: true });
  });
});
