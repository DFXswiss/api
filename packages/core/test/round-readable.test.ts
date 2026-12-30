import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AmountType, roundReadable } from '../src';

test('assets round to five significant digits by default', () => {
  assert.equal(roundReadable(1.234567, AmountType.ASSET), 1.2346);
  assert.equal(roundReadable(0.000123456, AmountType.ASSET), 0.00012346);
  assert.equal(roundReadable(123456.7, AmountType.ASSET), 123460);
  assert.equal(roundReadable(1.234565, AmountType.ASSET_FEE), 1.2346);
});

test('assets round to a given precision', () => {
  assert.equal(roundReadable(1.234567, AmountType.ASSET, 3), 1.23);
  assert.equal(roundReadable(0.0015, AmountType.ASSET_FEE, 1), 0.002);
});

test('fiat rounds to cents', () => {
  assert.equal(roundReadable(1.236, AmountType.FIAT), 1.24);
  assert.equal(roundReadable(1.234, AmountType.FIAT), 1.23);
  assert.equal(roundReadable(1111111.1111, AmountType.FIAT), 1111111.11);
});

test('fiat fees round up to cents, below one cent to the nearest cent', () => {
  assert.equal(roundReadable(1.231, AmountType.FIAT_FEE), 1.24);
  assert.equal(roundReadable(0.011, AmountType.FIAT_FEE), 0.02);
  assert.equal(roundReadable(0.004, AmountType.FIAT_FEE), 0);
  assert.equal(roundReadable(0.006, AmountType.FIAT_FEE), 0.01);
});

test('ties round half up', () => {
  // Half-even would give 1.2344, 0.12, 1.12 and 0.
  assert.equal(roundReadable(1.23445, AmountType.ASSET), 1.2345);
  assert.equal(roundReadable(1.23445, AmountType.ASSET_FEE), 1.2345);
  assert.equal(roundReadable(0.125, AmountType.FIAT), 0.13);
  assert.equal(roundReadable(1.125, AmountType.FIAT), 1.13);
  assert.equal(roundReadable(0.005, AmountType.FIAT_FEE), 0.01);
});

test('negative asset ties round away from zero', () => {
  // Half-ceil would give -1.2344.
  assert.equal(roundReadable(-1.23445, AmountType.ASSET), -1.2345);
});

test('an asset precision of 0 is passed on, not replaced by the default', () => {
  // Only a missing precision falls back to 5; bignumber.js refuses 0.
  assert.throws(() => roundReadable(1.5, AmountType.ASSET, 0), /precision|out of range/i);
});

test('amount types keep their values', () => {
  assert.deepEqual(Object.values(AmountType), ['Asset', 'Fiat', 'AssetFee', 'FiatFee']);
});
