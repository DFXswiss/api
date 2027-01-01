import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Entity } from 'typeorm';
import {
  COUNTRY_DTO_COLUMNS,
  CountryBase,
  CountryDto,
  CountryDtoMapper,
  CountryRealUnitDto,
  RealUnitNationality,
  RealUnitResidence,
  TaxTinRequirement,
} from '../src';

@Entity('country')
class Country extends CountryBase {}

// The TIN part of a country with the column defaults and no format.
const TIN_DEFAULTS = '"tinIndividual":"Required","tinEntity":"Required","tinFormat":null,"tinFormatDescription":null';

// The CARF part of a country with the column defaults, the end of every DTO.
const CARF_DEFAULTS = '"carfEnable":false,"carfReciprocal":null';

function country(values: Partial<Country>): Country {
  return Object.assign(new Country(), {
    id: 7,
    symbol: 'CH',
    symbol3: 'CHE',
    name: 'Switzerland',
    foreignName: 'Schweiz',
    dfxEnable: true,
    dfxOrganizationEnable: false,
    lockEnable: true,
    ipEnable: true,
    fatfEnable: true,
    nationalityEnable: true,
    nationalityStepEnable: true,
    bankEnable: true,
    cryptoEnable: true,
    checkoutEnable: true,
    realunitResidence: RealUnitResidence.OTHER,
    realunitNationality: RealUnitNationality.OK,
    taxTinIndividual: TaxTinRequirement.REQUIRED,
    taxTinEntity: TaxTinRequirement.REQUIRED,
    carfEnable: false,
    ...values,
  });
}

test('country dto keeps the key order of the API', () => {
  const dto = CountryDtoMapper.entityToDto(country({ realunitIpEnable: true, realunitTaxExisting: false }));

  assert.ok(dto instanceof CountryDto);
  assert.ok(dto.realunit instanceof CountryRealUnitDto);
  assert.equal(
    JSON.stringify(dto),
    '{"id":7,"symbol":"CH","symbol3":"CHE","name":"Switzerland","foreignName":"Schweiz","locationAllowed":true,' +
      '"ibanAllowed":true,"kycAllowed":true,"kycOrganizationAllowed":false,"nationalityAllowed":true,"bankAllowed":true,' +
      '"cardAllowed":true,"cryptoAllowed":true,"realunit":{"residence":"' +
      RealUnitResidence.OTHER +
      '","nationality":"' +
      RealUnitNationality.OK +
      '","residenceExisting":null,"nationalityExisting":null,"ipEnable":true,"ipExisting":null,"taxEnable":null,"taxExisting":false},' +
      TIN_DEFAULTS +
      ',' +
      CARF_DEFAULTS +
      '}',
  );
});

const REALUNIT_NULLS =
  '{"residence":"' +
  RealUnitResidence.OTHER +
  '","nationality":"' +
  RealUnitNationality.OK +
  '","residenceExisting":null,"nationalityExisting":null,"ipEnable":null,"ipExisting":null,"taxEnable":null,"taxExisting":null}';

test('country dto returns null for every undefined optional realunit field', () => {
  const dto = CountryDtoMapper.entityToDto(
    country({
      realunitResidenceExisting: undefined,
      realunitNationalityExisting: undefined,
      realunitIpEnable: undefined,
      realunitIpExisting: undefined,
      realunitTaxEnable: undefined,
      realunitTaxExisting: undefined,
    }),
  );

  assert.equal(JSON.stringify(dto.realunit), REALUNIT_NULLS);
});

test('country dto returns null for every null optional realunit field', () => {
  const dto = CountryDtoMapper.entityToDto(
    country({
      realunitResidenceExisting: null,
      realunitNationalityExisting: null,
      realunitIpEnable: null,
      realunitIpExisting: null,
      realunitTaxEnable: null,
      realunitTaxExisting: null,
    } as unknown as Partial<Country>),
  );

  assert.equal(JSON.stringify(dto.realunit), REALUNIT_NULLS);
});

test('country dto combines the switches', () => {
  const [noDfx, noFatf, noBank] = CountryDtoMapper.entitiesToDto([
    country({ dfxEnable: false }),
    country({ fatfEnable: false, foreignName: undefined }),
    country({ bankEnable: false, checkoutEnable: false }),
  ]);

  assert.equal(noDfx.kycAllowed, false);
  assert.equal(noDfx.bankAllowed, false);
  assert.equal(noDfx.cardAllowed, true);
  assert.equal(noFatf.ibanAllowed, false);
  assert.equal(noFatf.cardAllowed, false);
  assert.equal(noFatf.bankAllowed, true);
  assert.equal(JSON.stringify(noFatf).includes('foreignName'), false);
  assert.equal(noBank.bankAllowed, false);
  assert.equal(noBank.cardAllowed, false);
});

// Each source flag gets its own on/off pattern over the four rows, so every
// pair of flags differs in at least one row and a swapped flag changes a JSON.
const FLAG_ROWS: { flags: Partial<Country>; allowed: string }[] = [
  {
    flags: {
      ipEnable: false,
      lockEnable: true,
      nationalityStepEnable: false,
      nationalityEnable: true,
      dfxEnable: false,
      bankEnable: true,
      cryptoEnable: false,
      fatfEnable: true,
      checkoutEnable: false,
      dfxOrganizationEnable: true,
    },
    allowed:
      '"locationAllowed":false,"ibanAllowed":true,"kycAllowed":false,"kycOrganizationAllowed":true,' +
      '"nationalityAllowed":false,"bankAllowed":false,"cardAllowed":false,"cryptoAllowed":false',
  },
  {
    flags: {
      ipEnable: false,
      lockEnable: false,
      nationalityStepEnable: false,
      nationalityEnable: true,
      dfxEnable: true,
      bankEnable: false,
      cryptoEnable: false,
      fatfEnable: true,
      checkoutEnable: true,
      dfxOrganizationEnable: false,
    },
    allowed:
      '"locationAllowed":false,"ibanAllowed":true,"kycAllowed":true,"kycOrganizationAllowed":false,' +
      '"nationalityAllowed":false,"bankAllowed":false,"cardAllowed":true,"cryptoAllowed":false',
  },
  {
    flags: {
      ipEnable: false,
      lockEnable: false,
      nationalityStepEnable: true,
      nationalityEnable: false,
      dfxEnable: false,
      bankEnable: true,
      cryptoEnable: true,
      fatfEnable: true,
      checkoutEnable: true,
      dfxOrganizationEnable: false,
    },
    allowed:
      '"locationAllowed":false,"ibanAllowed":true,"kycAllowed":false,"kycOrganizationAllowed":false,' +
      '"nationalityAllowed":true,"bankAllowed":false,"cardAllowed":true,"cryptoAllowed":true',
  },
  {
    flags: {
      ipEnable: true,
      lockEnable: false,
      nationalityStepEnable: false,
      nationalityEnable: false,
      dfxEnable: false,
      bankEnable: false,
      cryptoEnable: true,
      fatfEnable: false,
      checkoutEnable: false,
      dfxOrganizationEnable: true,
    },
    allowed:
      '"locationAllowed":true,"ibanAllowed":false,"kycAllowed":false,"kycOrganizationAllowed":true,' +
      '"nationalityAllowed":false,"bankAllowed":false,"cardAllowed":false,"cryptoAllowed":true',
  },
];

test('country dto maps each source flag to its own field', () => {
  for (const { flags, allowed } of FLAG_ROWS) {
    const dto = CountryDtoMapper.entityToDto(country(flags));

    assert.equal(
      JSON.stringify(dto),
      '{"id":7,"symbol":"CH","symbol3":"CHE","name":"Switzerland","foreignName":"Schweiz",' +
        allowed +
        ',"realunit":' +
        REALUNIT_NULLS +
        ',' +
        TIN_DEFAULTS +
        ',' +
        CARF_DEFAULTS +
        '}',
    );
  }
});

// Each optional realunit flag gets its own true/false/null pattern over the
// three rows and is false in one of them, so a swapped flag or a `||` in
// place of `?? null` changes a JSON.
const REALUNIT_ROWS: { flags: Partial<Country>; json: string }[] = [
  {
    flags: {
      realunitResidenceExisting: true,
      realunitNationalityExisting: false,
      realunitIpEnable: false,
      realunitIpExisting: undefined,
      realunitTaxEnable: true,
      realunitTaxExisting: undefined,
    },
    json: '"residenceExisting":true,"nationalityExisting":false,"ipEnable":false,"ipExisting":null,"taxEnable":true,"taxExisting":null',
  },
  {
    flags: {
      realunitResidenceExisting: false,
      realunitNationalityExisting: true,
      realunitIpEnable: undefined,
      realunitIpExisting: false,
      realunitTaxEnable: undefined,
      realunitTaxExisting: true,
    },
    json: '"residenceExisting":false,"nationalityExisting":true,"ipEnable":null,"ipExisting":false,"taxEnable":null,"taxExisting":true',
  },
  {
    flags: {
      realunitResidenceExisting: undefined,
      realunitNationalityExisting: undefined,
      realunitIpEnable: true,
      realunitIpExisting: true,
      realunitTaxEnable: false,
      realunitTaxExisting: false,
    },
    json: '"residenceExisting":null,"nationalityExisting":null,"ipEnable":true,"ipExisting":true,"taxEnable":false,"taxExisting":false',
  },
];

test('country dto maps each optional realunit flag to its own field and keeps false', () => {
  for (const { flags, json } of REALUNIT_ROWS) {
    const dto = CountryDtoMapper.entityToDto(country(flags));

    assert.equal(
      JSON.stringify(dto.realunit),
      '{"residence":"' + RealUnitResidence.OTHER + '","nationality":"' + RealUnitNationality.OK + '",' + json + '}',
    );
  }
});

test('realunit enums keep their values', () => {
  assert.deepEqual(Object.values(RealUnitResidence), ['Allowed', 'Sanction', 'Restricted', 'Other']);
  assert.deepEqual(Object.values(RealUnitNationality), ['Ok', 'Blocked', 'Exception']);
});

test('tin requirement keeps the values of the backend', () => {
  assert.deepEqual(Object.entries(TaxTinRequirement), [
    ['REQUIRED', 'Required'],
    ['OPTIONAL', 'Optional'],
    ['NOT_ISSUED', 'NotIssued'],
  ]);
});

// Each requirement level for individuals and entities apart: the two columns
// take different levels in every row, so swapped columns change a JSON.
const TIN_LEVEL_ROWS: { flags: Partial<Country>; json: string }[] = [
  {
    flags: { taxTinIndividual: TaxTinRequirement.REQUIRED, taxTinEntity: TaxTinRequirement.OPTIONAL },
    json: '"tinIndividual":"Required","tinEntity":"Optional"',
  },
  {
    flags: { taxTinIndividual: TaxTinRequirement.OPTIONAL, taxTinEntity: TaxTinRequirement.NOT_ISSUED },
    json: '"tinIndividual":"Optional","tinEntity":"NotIssued"',
  },
  {
    flags: { taxTinIndividual: TaxTinRequirement.NOT_ISSUED, taxTinEntity: TaxTinRequirement.REQUIRED },
    json: '"tinIndividual":"NotIssued","tinEntity":"Required"',
  },
];

test('country dto maps each tin requirement level of individuals and entities', () => {
  for (const { flags, json } of TIN_LEVEL_ROWS) {
    const dto = CountryDtoMapper.entityToDto(country(flags));

    assert.ok(
      JSON.stringify(dto).endsWith(
        ',' + json + ',"tinFormat":null,"tinFormatDescription":null,' + CARF_DEFAULTS + '}',
      ),
    );
  }
});

test('country dto keeps the tin format and its description, and maps no format to null', () => {
  const withFormat = CountryDtoMapper.entityToDto(
    country({ taxTinFormat: '\\d{3}\\.\\d{4}\\.\\d{4}\\.\\d{2}', taxTinFormatDescription: '756.XXXX.XXXX.XX' }),
  );
  assert.ok(
    JSON.stringify(withFormat).endsWith(
      ',"tinIndividual":"Required","tinEntity":"Required","tinFormat":"\\\\d{3}\\\\.\\\\d{4}\\\\.\\\\d{4}\\\\.\\\\d{2}",' +
        '"tinFormatDescription":"756.XXXX.XXXX.XX",' +
        CARF_DEFAULTS +
        '}',
    ),
  );

  // Each format column on its own: one set, the other undefined or NULL.
  const onlyFormat = CountryDtoMapper.entityToDto(country({ taxTinFormat: '\\d{9}' }));
  assert.equal(onlyFormat.tinFormat, '\\d{9}');
  assert.equal(onlyFormat.tinFormatDescription, null);
  const onlyDescription = CountryDtoMapper.entityToDto(
    country({ taxTinFormat: null, taxTinFormatDescription: '9 digits' } as unknown as Partial<Country>),
  );
  assert.equal(onlyDescription.tinFormat, null);
  assert.equal(onlyDescription.tinFormatDescription, '9 digits');

  for (const empty of [undefined, null]) {
    const dto = CountryDtoMapper.entityToDto(
      country({ taxTinFormat: empty, taxTinFormatDescription: empty } as unknown as Partial<Country>),
    );
    assert.ok(JSON.stringify(dto).endsWith(',' + TIN_DEFAULTS + ',' + CARF_DEFAULTS + '}'));
  }
});

// The two flags take different values in every row but the first, so swapped
// columns or a `||` in place of `?? null` change a JSON.
test('country dto maps each carf flag to its own field and maps no value to null', () => {
  const rows: { flags: Partial<Country>; json: string }[] = [
    { flags: { carfEnable: true, carfReciprocal: true }, json: '"carfEnable":true,"carfReciprocal":true' },
    { flags: { carfEnable: true, carfReciprocal: false }, json: '"carfEnable":true,"carfReciprocal":false' },
    { flags: { carfEnable: false, carfReciprocal: true }, json: '"carfEnable":false,"carfReciprocal":true' },
    { flags: { carfEnable: false, carfReciprocal: undefined }, json: CARF_DEFAULTS },
    { flags: { carfEnable: false, carfReciprocal: null } as unknown as Partial<Country>, json: CARF_DEFAULTS },
  ];

  for (const { flags, json } of rows) {
    const dto = CountryDtoMapper.entityToDto(country(flags));

    assert.ok(JSON.stringify(dto).endsWith(',"tinFormatDescription":null,' + json + '}'));
  }
});

test('country dto columns are the columns the mapper reads', () => {
  assert.deepEqual(COUNTRY_DTO_COLUMNS, [
    'id',
    'symbol',
    'symbol3',
    'name',
    'foreignName',
    'ipEnable',
    'fatfEnable',
    'dfxEnable',
    'dfxOrganizationEnable',
    'nationalityStepEnable',
    'bankEnable',
    'checkoutEnable',
    'cryptoEnable',
    'realunitResidence',
    'realunitNationality',
    'realunitResidenceExisting',
    'realunitNationalityExisting',
    'realunitIpEnable',
    'realunitIpExisting',
    'realunitTaxEnable',
    'realunitTaxExisting',
    'taxTinIndividual',
    'taxTinEntity',
    'taxTinFormat',
    'taxTinFormatDescription',
    'carfEnable',
    'carfReciprocal',
  ]);
});
