import { Column } from 'typeorm';
import { CoreEntity } from './core.entity';

// Public columns of a fiat currency. Consumers declare @Entity('fiat').
export abstract class FiatBase extends CoreEntity {
  @Column({ unique: true, length: 256 })
  name: string;

  @Column({ default: false })
  buyable: boolean;

  @Column({ default: false })
  sellable: boolean;

  @Column({ default: false })
  cardBuyable: boolean;

  @Column({ default: false })
  cardSellable: boolean;

  @Column({ default: false })
  instantBuyable: boolean;

  @Column({ default: false })
  instantSellable: boolean;

  @Column({ default: true })
  refundEnabled: boolean;

  @Column({ type: 'float', nullable: true })
  approxPriceChf?: number;
}
