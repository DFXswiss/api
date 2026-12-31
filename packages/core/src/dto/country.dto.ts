import { CountryBase } from '../entity/country.base';
import { RealUnitNationality, RealUnitResidence } from '../entity/realunit.enum';
import { TaxTinRequirement } from '../entity/tax-tin.enum';

export class CountryRealUnitDto {
  residence: RealUnitResidence;
  nationality: RealUnitNationality;
  residenceExisting: boolean | null;
  nationalityExisting: boolean | null;
  ipEnable: boolean | null;
  ipExisting: boolean | null;
  taxEnable: boolean | null;
  taxExisting: boolean | null;
}

export class CountryDto {
  id: number;
  symbol: string;
  symbol3: string;
  name: string;
  foreignName?: string;
  locationAllowed: boolean;
  ibanAllowed: boolean;
  kycAllowed: boolean;
  kycOrganizationAllowed: boolean;
  nationalityAllowed: boolean;
  bankAllowed: boolean;
  cardAllowed: boolean;
  cryptoAllowed: boolean;
  realunit: CountryRealUnitDto;
  tinIndividual: TaxTinRequirement;
  tinEntity: TaxTinRequirement;
  tinFormat: string | null;
  tinFormatDescription: string | null;
  carfEnable: boolean;
  carfReciprocal: boolean | null;
}

// The columns CountryDtoMapper reads; a consumer may select only these.
export const COUNTRY_DTO_COLUMNS: (keyof CountryBase)[] = [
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
];

export class CountryDtoMapper {
  static entityToDto(country: CountryBase): CountryDto {
    const realunit: CountryRealUnitDto = {
      residence: country.realunitResidence,
      nationality: country.realunitNationality,
      residenceExisting: country.realunitResidenceExisting ?? null,
      nationalityExisting: country.realunitNationalityExisting ?? null,
      ipEnable: country.realunitIpEnable ?? null,
      ipExisting: country.realunitIpExisting ?? null,
      taxEnable: country.realunitTaxEnable ?? null,
      taxExisting: country.realunitTaxExisting ?? null,
    };

    const dto: CountryDto = {
      id: country.id,
      symbol: country.symbol,
      symbol3: country.symbol3,
      name: country.name,
      foreignName: country.foreignName,
      locationAllowed: country.ipEnable,
      ibanAllowed: country.fatfEnable,
      kycAllowed: country.dfxEnable,
      kycOrganizationAllowed: country.dfxOrganizationEnable,
      nationalityAllowed: country.nationalityStepEnable,
      bankAllowed: country.bankEnable && country.dfxEnable,
      cardAllowed: country.checkoutEnable && country.fatfEnable,
      cryptoAllowed: country.cryptoEnable,
      realunit: Object.assign(new CountryRealUnitDto(), realunit),
      tinIndividual: country.taxTinIndividual,
      tinEntity: country.taxTinEntity,
      tinFormat: country.taxTinFormat ?? null,
      tinFormatDescription: country.taxTinFormatDescription ?? null,
      carfEnable: country.carfEnable,
      carfReciprocal: country.carfReciprocal ?? null,
    };

    return Object.assign(new CountryDto(), dto);
  }

  static entitiesToDto(countries: CountryBase[]): CountryDto[] {
    return countries.map((country) => CountryDtoMapper.entityToDto(country));
  }
}
