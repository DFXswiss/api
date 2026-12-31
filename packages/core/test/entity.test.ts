import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Entity, getMetadataArgsStorage } from 'typeorm';
import {
  AssetBase,
  AssetCategory,
  Blockchain,
  CoreEntity,
  CountryBase,
  FiatBase,
  LanguageBase,
  RealUnitNationality,
  RealUnitResidence,
  TaxTinRequirement,
} from '../src';

type ColumnSpec = [property: string, mode: string, options: Record<string, unknown>];

// The class and its parents, as TypeORM collects the columns of an entity.
function inheritanceTree(target: Function): Function[] {
  const tree: Function[] = [];
  for (let current = target; current !== Function.prototype; current = Object.getPrototypeOf(current)) {
    tree.push(current);
  }
  return tree;
}

// The column definitions as TypeORM records them for the class and its
// parents; a type inferred from the property type is shown by its
// constructor name.
function columnsOf(target: Function): ColumnSpec[] {
  return getMetadataArgsStorage()
    .filterColumns(inheritanceTree(target))
    .map((column) => {
      const options: Record<string, unknown> = { ...column.options };
      if (typeof options.type === 'function') options.type = options.type.name;
      return [column.propertyName, column.mode, options];
    });
}

// Boolean columns with their default value.
const defaultTrue = { default: true, type: 'Boolean' };
const defaultFalse = { default: false, type: 'Boolean' };

const coreColumns: ColumnSpec[] = [
  ['id', 'regular', { type: 'Number', primary: true }],
  ['updated', 'updateDate', {}],
  ['created', 'createDate', {}],
];

test('core entity has a generated id and the two timestamps', () => {
  assert.deepEqual(columnsOf(CoreEntity), coreColumns);
  assert.deepEqual(getMetadataArgsStorage().generations.filter((generation) => generation.target === CoreEntity), [
    { target: CoreEntity, propertyName: 'id', strategy: 'increment' },
  ]);
  assert.equal(getMetadataArgsStorage().filterTables(CoreEntity).length, 0);
});

test('language base columns', () => {
  assert.deepEqual(columnsOf(LanguageBase), [
    ...coreColumns,
    ['symbol', 'regular', { unique: true, length: 10, type: 'String' }],
    ['name', 'regular', { length: 256, type: 'String' }],
    ['foreignName', 'regular', { length: 256, type: 'String' }],
    ['enable', 'regular', defaultTrue],
  ]);
});

test('country base columns', () => {
  const optionalFlag = { nullable: true, type: 'Boolean' };

  assert.deepEqual(columnsOf(CountryBase), [
    ...coreColumns,
    ['symbol', 'regular', { unique: true, length: 10, type: 'String' }],
    ['symbol3', 'regular', { unique: true, length: 10, type: 'String' }],
    ['name', 'regular', { length: 256, type: 'String' }],
    ['foreignName', 'regular', { length: 256, nullable: true, type: 'String' }],
    ['dfxEnable', 'regular', defaultTrue],
    ['dfxOrganizationEnable', 'regular', defaultFalse],
    ['lockEnable', 'regular', defaultTrue],
    ['ipEnable', 'regular', defaultTrue],
    ['fatfEnable', 'regular', defaultTrue],
    ['nationalityEnable', 'regular', defaultTrue],
    ['nationalityStepEnable', 'regular', defaultTrue],
    ['bankEnable', 'regular', defaultTrue],
    ['cryptoEnable', 'regular', defaultTrue],
    ['checkoutEnable', 'regular', defaultTrue],
    ['realunitResidence', 'regular', { length: 32, default: RealUnitResidence.OTHER, type: 'String' }],
    ['realunitNationality', 'regular', { length: 32, default: RealUnitNationality.OK, type: 'String' }],
    ['realunitResidenceExisting', 'regular', optionalFlag],
    ['realunitNationalityExisting', 'regular', optionalFlag],
    ['realunitIpEnable', 'regular', optionalFlag],
    ['realunitIpExisting', 'regular', optionalFlag],
    ['realunitTaxEnable', 'regular', optionalFlag],
    ['realunitTaxExisting', 'regular', optionalFlag],
    ['taxTinIndividual', 'regular', { length: 256, default: TaxTinRequirement.REQUIRED, type: 'String' }],
    ['taxTinEntity', 'regular', { length: 256, default: TaxTinRequirement.REQUIRED, type: 'String' }],
    ['taxTinFormat', 'regular', { length: 256, nullable: true, type: 'String' }],
    ['taxTinFormatDescription', 'regular', { length: 256, nullable: true, type: 'String' }],
    ['carfEnable', 'regular', defaultFalse],
    ['carfReciprocal', 'regular', optionalFlag],
  ]);
  // The backend owns the CHECK constraints of the requirement columns.
  assert.equal(getMetadataArgsStorage().checks.filter((check) => check.target === CountryBase).length, 0);
});

test('fiat base columns', () => {
  assert.deepEqual(columnsOf(FiatBase), [
    ...coreColumns,
    ['name', 'regular', { unique: true, length: 256, type: 'String' }],
    ['buyable', 'regular', defaultFalse],
    ['sellable', 'regular', defaultFalse],
    ['cardBuyable', 'regular', defaultFalse],
    ['cardSellable', 'regular', defaultFalse],
    ['instantBuyable', 'regular', defaultFalse],
    ['instantSellable', 'regular', defaultFalse],
    ['refundEnabled', 'regular', defaultTrue],
    ['approxPriceChf', 'regular', { type: 'float', nullable: true }],
  ]);
});

test('asset base columns', () => {
  const text = { length: 256, type: 'String' };
  const optionalText = { length: 256, nullable: true, type: 'String' };
  const price = { type: 'float', nullable: true };

  assert.deepEqual(columnsOf(AssetBase), [
    ...coreColumns,
    ['chainId', 'regular', { nullable: true, type: 'String' }],
    ['decimals', 'regular', { type: 'int', nullable: true }],
    ['name', 'regular', text],
    ['uniqueName', 'regular', text],
    ['description', 'regular', optionalText],
    ['type', 'regular', text],
    ['category', 'regular', { length: 256, default: AssetCategory.PUBLIC, type: 'String' }],
    ['dexName', 'regular', optionalText],
    ['buyable', 'regular', defaultTrue],
    ['sellable', 'regular', defaultTrue],
    ['cardBuyable', 'regular', defaultTrue],
    ['cardSellable', 'regular', defaultTrue],
    ['instantBuyable', 'regular', defaultTrue],
    ['instantSellable', 'regular', defaultTrue],
    ['refundEnabled', 'regular', defaultTrue],
    ['paymentEnabled', 'regular', defaultFalse],
    ['refEnabled', 'regular', defaultFalse],
    ['comingSoon', 'regular', defaultFalse],
    ['personalIbanEnabled', 'regular', defaultFalse],
    ['blockchain', 'regular', { length: 256, default: Blockchain.BITCOIN, type: 'String' }],
    ['sortOrder', 'regular', { nullable: true, type: 'Number' }],
    ['approxPriceUsd', 'regular', price],
    ['approxPriceChf', 'regular', price],
    ['approxPriceEur', 'regular', price],
    ['financialType', 'regular', optionalText],
  ]);
});

test('a consumer entity inherits the columns and may add its own', () => {
  @Entity('language')
  class Language extends LanguageBase {}

  const [table] = getMetadataArgsStorage().filterTables(Language);
  assert.equal(table.name, 'language');
  assert.deepEqual(
    columnsOf(Language).map(([property]) => property),
    ['id', 'updated', 'created', 'symbol', 'name', 'foreignName', 'enable'],
  );
  assert.equal(getMetadataArgsStorage().filterTables(LanguageBase).length, 0);
});
