import { Column } from 'typeorm';
import { CoreEntity } from './core.entity';
import { RealUnitNationality, RealUnitResidence } from './realunit.enum';
import { TaxTinRequirement } from './tax-tin.enum';

// Public columns of a country. Consumers declare @Entity('country').
export abstract class CountryBase extends CoreEntity {
  @Column({ unique: true, length: 10 })
  symbol: string;

  @Column({ unique: true, length: 10 })
  symbol3: string;

  @Column({ length: 256 })
  name: string;

  @Column({ length: 256, nullable: true })
  foreignName?: string;

  @Column({ default: true })
  dfxEnable: boolean;

  @Column({ default: false })
  dfxOrganizationEnable: boolean;

  @Column({ default: true })
  lockEnable: boolean;

  @Column({ default: true })
  ipEnable: boolean;

  @Column({ default: true })
  fatfEnable: boolean;

  @Column({ default: true })
  nationalityEnable: boolean;

  @Column({ default: true })
  nationalityStepEnable: boolean;

  @Column({ default: true })
  bankEnable: boolean;

  @Column({ default: true })
  cryptoEnable: boolean;

  @Column({ default: true })
  checkoutEnable: boolean;

  @Column({ length: 32, default: RealUnitResidence.OTHER })
  realunitResidence: RealUnitResidence;

  @Column({ length: 32, default: RealUnitNationality.OK })
  realunitNationality: RealUnitNationality;

  @Column({ nullable: true })
  realunitResidenceExisting?: boolean;

  @Column({ nullable: true })
  realunitNationalityExisting?: boolean;

  @Column({ nullable: true })
  realunitIpEnable?: boolean;

  @Column({ nullable: true })
  realunitIpExisting?: boolean;

  @Column({ nullable: true })
  realunitTaxEnable?: boolean;

  @Column({ nullable: true })
  realunitTaxExisting?: boolean;

  // The tax self-certification settings of the country: whether a tax
  // residence there is declared with a TIN, for individuals and for entities
  // (TaxTinRequirement), and the format a given TIN must match (a regular
  // expression matched whole; NULL: no format check) with its description.
  // The backend owns the CHECK constraints on the two requirement columns.
  @Column({ length: 256, default: TaxTinRequirement.REQUIRED })
  taxTinIndividual: TaxTinRequirement;

  @Column({ length: 256, default: TaxTinRequirement.REQUIRED })
  taxTinEntity: TaxTinRequirement;

  @Column({ length: 256, nullable: true })
  taxTinFormat?: string;

  @Column({ length: 256, nullable: true })
  taxTinFormatDescription?: string;

  // Whether Switzerland exchanges information on crypto-assets with the country
  // automatically (CARF), and whether the exchange is reciprocal: a country
  // with both true receives data (NULL: not set).
  @Column({ default: false })
  carfEnable: boolean;

  @Column({ nullable: true })
  carfReciprocal?: boolean;
}
