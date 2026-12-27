import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AssetBase, AssetCategory, AssetDetailDto, AssetDto, AssetDtoMapper, AssetType, Blockchain, FeeTier } from '../src';

class Asset extends AssetBase {}

function asset(values: Partial<Asset>): Asset {
  return Object.assign(new Asset(), {
    id: 113,
    name: 'BTC',
    uniqueName: 'Bitcoin/BTC',
    description: 'Bitcoin',
    type: AssetType.COIN,
    category: AssetCategory.PUBLIC,
    dexName: 'BTC',
    chainId: null,
    decimals: 8,
    buyable: true,
    sellable: true,
    cardBuyable: true,
    cardSellable: true,
    instantBuyable: true,
    instantSellable: true,
    refundEnabled: true,
    paymentEnabled: false,
    refEnabled: true,
    comingSoon: false,
    personalIbanEnabled: false,
    blockchain: Blockchain.BITCOIN,
    sortOrder: 1,
    approxPriceUsd: 55000,
    approxPriceChf: 50000,
    approxPriceEur: 52000,
    financialType: 'BTC',
    ...values,
  });
}

const open = { explorerUrl: 'https://explorer.example/btc', available: true, sellOpen: true };
const limits = { ...open, minVolume: 1, maxVolume: 1000000 };

test('asset dto keeps the key order of the API', () => {
  const dto = AssetDtoMapper.toDto(asset({}), open);

  assert.ok(dto instanceof AssetDto);
  assert.equal(
    JSON.stringify(dto),
    '{"id":113,"name":"BTC","chainId":null,"decimals":8,"explorerUrl":"https://explorer.example/btc",' +
      '"uniqueName":"Bitcoin/BTC","description":"Bitcoin","type":"Coin","category":"Public","dexName":"BTC",' +
      '"feeTier":"Tier1","comingSoon":false,"buyable":true,"sellable":true,"instantBuyable":true,' +
      '"instantSellable":true,"cardBuyable":false,"cardSellable":false,"blockchain":"Bitcoin","sortOrder":1}',
  );
});

test('asset dto drops undefined optional fields like JSON of the API', () => {
  const dto = AssetDtoMapper.toDto(
    asset({ name: 'USDT', description: undefined, dexName: undefined, sortOrder: undefined, decimals: undefined }),
    { available: true, sellOpen: true },
  );

  assert.equal(
    JSON.stringify(dto),
    '{"id":113,"name":"USDT","chainId":null,"uniqueName":"Bitcoin/BTC","type":"Coin","category":"Public",' +
      '"feeTier":"Tier2","comingSoon":false,"buyable":true,"sellable":true,"instantBuyable":true,' +
      '"instantSellable":true,"cardBuyable":false,"cardSellable":false,"blockchain":"Bitcoin"}',
  );
  assert.equal(dto.feeTier, FeeTier.TIER2);
});

test('asset dto keeps null optional fields as null like JSON of the API', () => {
  const dto = AssetDtoMapper.toDto(
    asset({ description: null, dexName: null, sortOrder: null, decimals: null } as unknown as Partial<Asset>),
    open,
  );

  assert.equal(
    JSON.stringify(dto),
    '{"id":113,"name":"BTC","chainId":null,"decimals":null,"explorerUrl":"https://explorer.example/btc",' +
      '"uniqueName":"Bitcoin/BTC","description":null,"type":"Coin","category":"Public","dexName":null,' +
      '"feeTier":"Tier1","comingSoon":false,"buyable":true,"sellable":true,"instantBuyable":true,' +
      '"instantSellable":true,"cardBuyable":false,"cardSellable":false,"blockchain":"Bitcoin","sortOrder":null}',
  );
});

test('asset dto closes buying and selling when the blockchain is not available', () => {
  const dto = AssetDtoMapper.toDto(asset({}), { ...open, available: false });

  assert.equal(dto.buyable, false);
  assert.equal(dto.sellable, false);
  assert.equal(dto.instantBuyable, false);
  assert.equal(dto.instantSellable, false);
});

test('asset dto closes selling when the blockchain is not in the sell list', () => {
  const dto = AssetDtoMapper.toDto(asset({}), { ...open, sellOpen: false });

  assert.equal(dto.buyable, true);
  assert.equal(dto.sellable, false);
  assert.equal(dto.instantSellable, true);
});

test('asset dto keeps the asset switches when they are off', () => {
  const dto = AssetDtoMapper.toDto(
    asset({ buyable: false, sellable: false, instantBuyable: false, instantSellable: false }),
    open,
  );

  assert.equal(dto.buyable, false);
  assert.equal(dto.sellable, false);
  assert.equal(dto.instantBuyable, false);
  assert.equal(dto.instantSellable, false);
});

// Each boolean column gets its own on/off pattern over the four rows, so every
// pair of columns differs in at least one row and a swapped flag changes a JSON.
const ASSET_FLAG_ROWS: { flags: Partial<Asset>; json: string }[] = [
  {
    flags: {
      buyable: true,
      sellable: false,
      instantBuyable: false,
      instantSellable: false,
      comingSoon: true,
      cardBuyable: true,
      cardSellable: true,
      refundEnabled: false,
      paymentEnabled: false,
      refEnabled: false,
      personalIbanEnabled: true,
    },
    json: '"comingSoon":true,"buyable":true,"sellable":false,"instantBuyable":false,"instantSellable":false',
  },
  {
    flags: {
      buyable: false,
      sellable: true,
      instantBuyable: false,
      instantSellable: false,
      comingSoon: true,
      cardBuyable: false,
      cardSellable: false,
      refundEnabled: true,
      paymentEnabled: true,
      refEnabled: false,
      personalIbanEnabled: true,
    },
    json: '"comingSoon":true,"buyable":false,"sellable":true,"instantBuyable":false,"instantSellable":false',
  },
  {
    flags: {
      buyable: false,
      sellable: false,
      instantBuyable: true,
      instantSellable: false,
      comingSoon: false,
      cardBuyable: true,
      cardSellable: false,
      refundEnabled: true,
      paymentEnabled: false,
      refEnabled: true,
      personalIbanEnabled: true,
    },
    json: '"comingSoon":false,"buyable":false,"sellable":false,"instantBuyable":true,"instantSellable":false',
  },
  {
    flags: {
      buyable: false,
      sellable: false,
      instantBuyable: false,
      instantSellable: true,
      comingSoon: false,
      cardBuyable: false,
      cardSellable: true,
      refundEnabled: false,
      paymentEnabled: true,
      refEnabled: true,
      personalIbanEnabled: false,
    },
    json: '"comingSoon":false,"buyable":false,"sellable":false,"instantBuyable":false,"instantSellable":true',
  },
];

test('asset dto maps each source flag to its own field', () => {
  for (const { flags, json } of ASSET_FLAG_ROWS) {
    const dto = AssetDtoMapper.toDto(asset(flags), open);

    assert.equal(
      JSON.stringify(dto),
      '{"id":113,"name":"BTC","chainId":null,"decimals":8,"explorerUrl":"https://explorer.example/btc",' +
        '"uniqueName":"Bitcoin/BTC","description":"Bitcoin","type":"Coin","category":"Public","dexName":"BTC",' +
        '"feeTier":"Tier1",' +
        json +
        ',"cardBuyable":false,"cardSellable":false,"blockchain":"Bitcoin","sortOrder":1}',
    );
  }
});

const assetSwitchesOff = { buyable: false, sellable: false, instantBuyable: false, instantSellable: false, comingSoon: false };
const assetConverted = { minVolume: 0.00002, maxVolume: 20 };
const assetZero = { minVolume: 0, maxVolume: 0 };

// One switch on at a time: buying or selling opens the limits, the instant
// switches alone do not.
const ASSET_SINGLE_SWITCH_ROWS: { flag: keyof typeof assetSwitchesOff; limits: typeof assetZero }[] = [
  { flag: 'buyable', limits: assetConverted },
  { flag: 'sellable', limits: assetConverted },
  { flag: 'instantBuyable', limits: assetZero },
  { flag: 'instantSellable', limits: assetZero },
  { flag: 'comingSoon', limits: assetZero },
];

test('asset detail dto opens the limits when buying or selling alone is on', () => {
  for (const { flag, limits: expected } of ASSET_SINGLE_SWITCH_ROWS) {
    const dto = AssetDtoMapper.toDetailDto(asset({ ...assetSwitchesOff, [flag]: true }), limits);

    assert.deepEqual(dto.limits, expected, flag);
  }
});

test('asset detail dto falls back to a price of 1 only when the CHF price is missing', () => {
  // A price of 0 divides and gives infinite limits.
  const dto = AssetDtoMapper.toDetailDto(asset({ approxPriceChf: 0 }), limits);

  assert.deepEqual(dto.limits, { minVolume: Infinity, maxVolume: Infinity });
});

test('asset detail dto converts the CHF limits with the asset price', () => {
  const dto = AssetDtoMapper.toDetailDto(asset({}), limits);

  assert.ok(dto instanceof AssetDetailDto);
  assert.equal(
    JSON.stringify(dto),
    '{"id":113,"name":"BTC","chainId":null,"decimals":8,"explorerUrl":"https://explorer.example/btc",' +
      '"uniqueName":"Bitcoin/BTC","description":"Bitcoin","type":"Coin","category":"Public","dexName":"BTC",' +
      '"feeTier":"Tier1","comingSoon":false,"buyable":true,"sellable":true,"instantBuyable":true,' +
      '"instantSellable":true,"cardBuyable":false,"cardSellable":false,"blockchain":"Bitcoin","sortOrder":1,' +
      '"limits":{"minVolume":0.00002,"maxVolume":20}}',
  );
});

test('asset detail dto has limits when only selling is open', () => {
  const dto = AssetDtoMapper.toDetailDto(asset({ buyable: false, approxPriceChf: 3 }), limits);

  assert.deepEqual(dto.limits, { minVolume: 0.33333, maxVolume: 333330 });
});

test('asset detail dto uses a price of 1 without a CHF price', () => {
  const dto = AssetDtoMapper.toDetailDto(asset({ approxPriceChf: undefined }), limits);

  assert.deepEqual(dto.limits, { minVolume: 1, maxVolume: 1000000 });
});

test('asset detail dto has zero limits when the asset is not tradable', () => {
  const dto = AssetDtoMapper.toDetailDto(asset({}), { ...limits, available: false });

  assert.deepEqual(dto.limits, { minVolume: 0, maxVolume: 0 });
});

test('asset dto passes a stored blockchain value outside the enum through unchanged', () => {
  // The column is varchar(256): stored data may hold a value the enum lacks.
  const stored = 'Talium' as string as Blockchain;
  assert.equal(Object.values(Blockchain).includes(stored), false);

  const dto = AssetDtoMapper.toDto(asset({ blockchain: stored }), open);
  const detail = AssetDtoMapper.toDetailDto(asset({ blockchain: stored }), limits);

  assert.equal(dto.blockchain, 'Talium');
  assert.equal(detail.blockchain, 'Talium');
  assert.ok(JSON.stringify(dto).endsWith('"blockchain":"Talium","sortOrder":1}'));
});

test('asset enums keep their values', () => {
  assert.deepEqual(Object.values(AssetType), ['Coin', 'Token', 'Custom', 'Custody', 'Pool', 'Presale']);
  assert.deepEqual(Object.values(AssetCategory), ['Public', 'Private']);
  assert.deepEqual(Object.values(FeeTier), ['Tier0', 'Tier1', 'Tier2', 'Tier3', 'Tier4']);
  assert.deepEqual(Object.values(Blockchain), [
    'Bitcoin',
    'Lightning',
    'Spark',
    'Arkade',
    'Firo',
    'Dash',
    'Monero',
    'Zano',
    'Ethereum',
    'Sepolia',
    'BinanceSmartChain',
    'Optimism',
    'Arbitrum',
    'Polygon',
    'Base',
    'Haqq',
    'Liquid',
    'Cardano',
    'InternetComputer',
    'DeFiChain',
    'Railgun',
    'Solana',
    'Gnosis',
    'Plasma',
    'Tron',
    'Citrea',
    'CitreaTestnet',
    'BitcoinTestnet4',
    'BitcoinRegtest',
    'BinancePay',
    'KucoinPay',
    'Kraken',
    'Binance',
    'XT',
    'MEXC',
    'MaerkiBaumann',
    'Olkypay',
    'OlkyFrozen',
    'Checkout',
    'Sumixx',
    'Yapeal',
    'Frick',
    'PLoan',
    'BF',
  ]);
});
