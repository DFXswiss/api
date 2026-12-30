import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FiatBase, FiatDetailDto, FiatDto, FiatDtoMapper, FiatPaymentMethod } from '../src';

class Fiat extends FiatBase {}

function fiat(values: Partial<Fiat>): Fiat {
  return Object.assign(new Fiat(), {
    id: 2,
    name: 'EUR',
    buyable: true,
    sellable: true,
    cardBuyable: true,
    cardSellable: true,
    instantBuyable: true,
    instantSellable: false,
    refundEnabled: true,
    approxPriceChf: 0.9,
    ...values,
  });
}

const context = { minVolume: 1, maxVolume: 1000000, allowedIbanCountries: ['CH', 'DE'] };

test('fiat dto keeps the key order of the API and never offers cards', () => {
  const dto = FiatDtoMapper.toDto(fiat({}));

  assert.ok(dto instanceof FiatDto);
  assert.equal(
    JSON.stringify(dto),
    '{"id":2,"name":"EUR","buyable":true,"sellable":true,"cardBuyable":false,"cardSellable":false,' +
      '"instantBuyable":true,"instantSellable":false}',
  );
});

test('fiat detail dto converts the CHF limits with the fiat price', () => {
  const dto = FiatDtoMapper.toDetailDto(fiat({}), context);

  assert.ok(dto instanceof FiatDetailDto);
  assert.equal(
    JSON.stringify(dto),
    '{"id":2,"name":"EUR","buyable":true,"sellable":true,"cardBuyable":false,"cardSellable":false,' +
      '"instantBuyable":true,"instantSellable":false,' +
      '"limits":{"Bank":{"minVolume":1.11,"maxVolume":1111111.11},"Instant":{"minVolume":1.11,"maxVolume":1111111.11},' +
      '"Card":{"minVolume":0,"maxVolume":0}},"allowedIbanCountries":["CH","DE"]}',
  );
});

test('fiat detail dto has zero limits for what is not tradable', () => {
  const dto = FiatDtoMapper.toDetailDto(
    fiat({ buyable: false, sellable: false, instantBuyable: false, instantSellable: false }),
    { ...context, allowedIbanCountries: [] },
  );

  assert.equal(
    JSON.stringify(dto.limits),
    '{"Bank":{"minVolume":0,"maxVolume":0},"Instant":{"minVolume":0,"maxVolume":0},"Card":{"minVolume":0,"maxVolume":0}}',
  );
  assert.deepEqual(dto.allowedIbanCountries, []);
});

// Each source flag gets its own on/off pattern over the three rows, so every
// pair of flags differs in at least one row and a swapped flag changes a JSON.
const FIAT_FLAG_ROWS: { flags: Partial<Fiat>; json: string }[] = [
  {
    flags: {
      buyable: true,
      sellable: false,
      instantBuyable: false,
      instantSellable: true,
      cardBuyable: true,
      cardSellable: false,
      refundEnabled: true,
    },
    json:
      '"buyable":true,"sellable":false,"cardBuyable":false,"cardSellable":false,' +
      '"instantBuyable":false,"instantSellable":true',
  },
  {
    flags: {
      buyable: false,
      sellable: true,
      instantBuyable: false,
      instantSellable: true,
      cardBuyable: false,
      cardSellable: true,
      refundEnabled: true,
    },
    json:
      '"buyable":false,"sellable":true,"cardBuyable":false,"cardSellable":false,' +
      '"instantBuyable":false,"instantSellable":true',
  },
  {
    flags: {
      buyable: false,
      sellable: false,
      instantBuyable: true,
      instantSellable: false,
      cardBuyable: true,
      cardSellable: true,
      refundEnabled: true,
    },
    json:
      '"buyable":false,"sellable":false,"cardBuyable":false,"cardSellable":false,' +
      '"instantBuyable":true,"instantSellable":false',
  },
];

test('fiat dto maps each source flag to its own field', () => {
  for (const { flags, json } of FIAT_FLAG_ROWS) {
    assert.equal(JSON.stringify(FiatDtoMapper.toDto(fiat(flags))), '{"id":2,"name":"EUR",' + json + '}');
  }
});

const converted = { minVolume: 1.11, maxVolume: 1111111.11 };
const zero = { minVolume: 0, maxVolume: 0 };
const allOff = { buyable: false, sellable: false, instantBuyable: false, instantSellable: false };

// One switch on at a time: bank buy or sell opens only the Bank limits,
// instant buy or sell only the Instant limits.
const SINGLE_SWITCH_ROWS: { flag: keyof typeof allOff; bank: typeof zero; instant: typeof zero }[] = [
  { flag: 'buyable', bank: converted, instant: zero },
  { flag: 'sellable', bank: converted, instant: zero },
  { flag: 'instantBuyable', bank: zero, instant: converted },
  { flag: 'instantSellable', bank: zero, instant: converted },
];

test('fiat detail dto opens the limits of the payment method whose switch is on', () => {
  for (const { flag, bank, instant } of SINGLE_SWITCH_ROWS) {
    const dto = FiatDtoMapper.toDetailDto(fiat({ ...allOff, [flag]: true }), context);

    assert.deepEqual(dto.limits[FiatPaymentMethod.BANK], bank, flag);
    assert.deepEqual(dto.limits[FiatPaymentMethod.INSTANT], instant, flag);
    assert.deepEqual(dto.limits[FiatPaymentMethod.CARD], zero, flag);
  }
});

test('fiat detail dto uses a price of 1 without a CHF price', () => {
  const dto = FiatDtoMapper.toDetailDto(fiat({ name: 'CHF', approxPriceChf: undefined }), context);

  assert.deepEqual(dto.limits[FiatPaymentMethod.BANK], { minVolume: 1, maxVolume: 1000000 });
});

test('fiat detail dto falls back to a price of 1 only when the CHF price is missing', () => {
  // Only a missing price falls back to 1; 0 divides and gives infinite limits.
  const dto = FiatDtoMapper.toDetailDto(fiat({ approxPriceChf: 0 }), context);

  assert.deepEqual(dto.limits[FiatPaymentMethod.BANK], { minVolume: Infinity, maxVolume: Infinity });
});

// The upstream fiat route masks the flags of a hidden currency after its
// mapper (all six false, limits kept). That mask is route-level and not part
// of this package: the mapper alone returns the stored, unmasked flags.
test('fiat mapper applies no currency display mask', () => {
  const usd = fiat({ id: 1, name: 'USD', instantSellable: true });

  assert.equal(
    JSON.stringify(FiatDtoMapper.toDto(usd)),
    '{"id":1,"name":"USD","buyable":true,"sellable":true,"cardBuyable":false,"cardSellable":false,' +
      '"instantBuyable":true,"instantSellable":true}',
  );

  const detail = FiatDtoMapper.toDetailDto(usd, context);
  assert.equal(detail.buyable, true);
  assert.equal(detail.sellable, true);
  assert.equal(detail.instantBuyable, true);
  assert.equal(detail.instantSellable, true);
  assert.deepEqual(detail.limits[FiatPaymentMethod.BANK], { minVolume: 1.11, maxVolume: 1111111.11 });
});

test('fiat payment methods keep their values', () => {
  assert.deepEqual(Object.values(FiatPaymentMethod), ['Bank', 'Instant', 'Card']);
});
