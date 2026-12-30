import { Column } from 'typeorm';
import { AssetCategory, AssetType } from './asset.enum';
import { Blockchain } from './blockchain.enum';
import { CoreEntity } from './core.entity';

// Public columns of an asset. Consumers declare @Entity('asset') and keep
// their private columns and relations in that subclass.
export abstract class AssetBase extends CoreEntity {
  @Column({ nullable: true })
  chainId?: string;

  @Column({ type: 'int', nullable: true })
  decimals?: number;

  @Column({ length: 256 })
  name: string;

  @Column({ length: 256 })
  uniqueName: string;

  @Column({ length: 256, nullable: true })
  description?: string;

  @Column({ length: 256 })
  type: AssetType;

  @Column({ length: 256, default: AssetCategory.PUBLIC })
  category: AssetCategory;

  @Column({ length: 256, nullable: true })
  dexName?: string;

  @Column({ default: true })
  buyable: boolean;

  @Column({ default: true })
  sellable: boolean;

  @Column({ default: true })
  cardBuyable: boolean;

  @Column({ default: true })
  cardSellable: boolean;

  @Column({ default: true })
  instantBuyable: boolean;

  @Column({ default: true })
  instantSellable: boolean;

  @Column({ default: true })
  refundEnabled: boolean;

  @Column({ default: false })
  paymentEnabled: boolean;

  @Column({ default: false })
  refEnabled: boolean;

  @Column({ default: false })
  comingSoon: boolean;

  @Column({ default: false })
  personalIbanEnabled: boolean;

  // The column is a plain varchar(256); the Blockchain enum is not a database
  // constraint. A stored value outside the enum is read as it is, and
  // AssetDtoMapper passes it through unchanged.
  @Column({ length: 256, default: Blockchain.BITCOIN })
  blockchain: Blockchain;

  @Column({ nullable: true })
  sortOrder?: number;

  @Column({ type: 'float', nullable: true })
  approxPriceUsd?: number;

  @Column({ type: 'float', nullable: true })
  approxPriceChf?: number;

  @Column({ type: 'float', nullable: true })
  approxPriceEur?: number;

  @Column({ length: 256, nullable: true })
  financialType?: string;
}
