import { AssetBase } from '../entity/asset.base';
import { AssetCategory, AssetType, FeeTier } from '../entity/asset.enum';
import { Blockchain } from '../entity/blockchain.enum';
import { AmountType, roundReadable } from '../util/round-readable';

export class AssetDto {
  id: number;
  name: string;
  chainId?: string;
  decimals?: number;
  explorerUrl?: string;
  uniqueName: string;
  description?: string;
  type: AssetType;
  category: AssetCategory;
  dexName?: string;
  feeTier: FeeTier;
  comingSoon: boolean;
  buyable: boolean;
  sellable: boolean;
  instantBuyable: boolean;
  instantSellable: boolean;
  cardBuyable: boolean;
  cardSellable: boolean;
  blockchain: Blockchain;
  sortOrder?: number;
}

export class AssetLimitsDto {
  minVolume: number;
  maxVolume: number;
}

export class AssetDetailDto extends AssetDto {
  limits: AssetLimitsDto;
}

// What the consumer knows about the asset's environment.
export interface AssetDtoContext {
  // Explorer link of the asset's blockchain, when there is one.
  explorerUrl?: string;
  // The product switch of the asset's blockchain is on.
  available: boolean;
  // The asset's blockchain is in the environment's sell list.
  sellOpen: boolean;
}

export interface AssetDetailDtoContext extends AssetDtoContext {
  // Volume limits in CHF.
  minVolume: number;
  maxVolume: number;
}

export class AssetDtoMapper {
  static toDto(asset: AssetBase, context: AssetDtoContext): AssetDto {
    const dto: AssetDto = {
      id: asset.id,
      name: asset.name,
      chainId: asset.chainId,
      decimals: asset.decimals,
      explorerUrl: context.explorerUrl,
      uniqueName: asset.uniqueName,
      description: asset.description,
      type: asset.type,
      category: asset.category,
      dexName: asset.dexName,
      feeTier: asset.name === 'BTC' ? FeeTier.TIER1 : FeeTier.TIER2,
      comingSoon: asset.comingSoon,
      buyable: asset.buyable && context.available,
      sellable: asset.sellable && context.sellOpen && context.available,
      instantBuyable: asset.instantBuyable && context.available,
      instantSellable: asset.instantSellable && context.available,
      cardBuyable: false,
      cardSellable: false,
      // Passed through unchanged, also a stored value outside the enum.
      blockchain: asset.blockchain,
      sortOrder: asset.sortOrder,
    };

    return Object.assign(new AssetDto(), dto);
  }

  static toDetailDto(asset: AssetBase, context: AssetDetailDtoContext): AssetDetailDto {
    const dto = AssetDtoMapper.toDto(asset, context);
    const isTradable = dto.buyable || dto.sellable;

    return Object.assign(new AssetDetailDto(), dto, {
      limits: isTradable ? AssetDtoMapper.convertLimits(asset, context) : { minVolume: 0, maxVolume: 0 },
    });
  }

  private static convertLimits(asset: AssetBase, context: AssetDetailDtoContext): AssetLimitsDto {
    const price = asset.approxPriceChf ?? 1;

    return {
      minVolume: roundReadable(context.minVolume / price, AmountType.ASSET),
      maxVolume: roundReadable(context.maxVolume / price, AmountType.ASSET),
    };
  }
}
