import { BigNumber } from 'bignumber.js';

export enum AmountType {
  ASSET = 'Asset',
  FIAT = 'Fiat',
  ASSET_FEE = 'AssetFee',
  FIAT_FEE = 'FiatFee',
}

function roundToValue(amount: number, value: number): number {
  return new BigNumber(Math.round(amount / value)).multipliedBy(value).toNumber();
}

function ceilToValue(amount: number, value: number): number {
  return new BigNumber(Math.ceil(amount / value)).multipliedBy(value).toNumber();
}

function round(amount: number, decimals: number): number {
  return roundToValue(amount, Math.pow(10, -decimals));
}

function ceil(amount: number, decimals: number): number {
  return ceilToValue(amount, Math.pow(10, -decimals));
}

function roundByPrecision(amount: number, precision: number): number {
  return new BigNumber(amount).precision(precision, BigNumber.ROUND_HALF_UP).toNumber();
}

// Rounds an amount for display: assets to significant digits, fiat to cents.
export function roundReadable(amount: number, type: AmountType, assetPrecision?: number): number {
  switch (type) {
    case AmountType.ASSET:
    case AmountType.ASSET_FEE:
      return roundByPrecision(amount, assetPrecision ?? 5);

    case AmountType.FIAT:
      return round(amount, 2);

    case AmountType.FIAT_FEE:
      return amount < 0.01 ? round(amount, 2) : ceil(amount, 2);
  }
}
