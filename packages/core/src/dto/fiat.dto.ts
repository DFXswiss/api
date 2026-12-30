import { FiatBase } from '../entity/fiat.base';
import { FiatPaymentMethod } from '../entity/fiat-payment-method.enum';
import { AmountType, roundReadable } from '../util/round-readable';

export class FiatDto {
  id: number;
  name: string;
  buyable: boolean;
  sellable: boolean;
  cardBuyable: boolean;
  cardSellable: boolean;
  instantBuyable: boolean;
  instantSellable: boolean;
}

export class VolumeLimitDto {
  minVolume: number;
  maxVolume: number;
}

export class FiatDetailDto extends FiatDto {
  limits: Record<FiatPaymentMethod, VolumeLimitDto>;
  allowedIbanCountries: string[];
}

// What the consumer computes for the detail view.
export interface FiatDetailDtoContext {
  // Volume limits in CHF.
  minVolume: number;
  maxVolume: number;
  // Country symbols whose IBANs are accepted; empty when the fiat is not buyable.
  allowedIbanCountries: string[];
}

export class FiatDtoMapper {
  static toDto(fiat: FiatBase): FiatDto {
    const dto: FiatDto = {
      id: fiat.id,
      name: fiat.name,
      buyable: fiat.buyable,
      sellable: fiat.sellable,
      cardBuyable: false,
      cardSellable: false,
      instantBuyable: fiat.instantBuyable,
      instantSellable: fiat.instantSellable,
    };

    return Object.assign(new FiatDto(), dto);
  }

  static toDetailDto(fiat: FiatBase, context: FiatDetailDtoContext): FiatDetailDto {
    const zero: VolumeLimitDto = { minVolume: 0, maxVolume: 0 };
    const isBankTradable = fiat.buyable || fiat.sellable;
    const isInstantTradable = fiat.instantBuyable || fiat.instantSellable;

    const limits: Record<FiatPaymentMethod, VolumeLimitDto> = {
      [FiatPaymentMethod.BANK]: isBankTradable ? FiatDtoMapper.convertLimits(fiat, context) : zero,
      [FiatPaymentMethod.INSTANT]: isInstantTradable ? FiatDtoMapper.convertLimits(fiat, context) : zero,
      [FiatPaymentMethod.CARD]: zero,
    };

    return Object.assign(new FiatDetailDto(), FiatDtoMapper.toDto(fiat), {
      limits,
      allowedIbanCountries: context.allowedIbanCountries,
    });
  }

  private static convertLimits(fiat: FiatBase, context: FiatDetailDtoContext): VolumeLimitDto {
    const price = fiat.approxPriceChf ?? 1;

    return {
      minVolume: roundReadable(context.minVolume / price, AmountType.FIAT),
      maxVolume: roundReadable(context.maxVolume / price, AmountType.FIAT),
    };
  }
}
