import { Module } from '@nestjs/common';
import { FeatureModule } from '../feature/feature.module';
import { WalletLoginMetricsController } from './wallet-login-metrics.controller';
import { WalletLoginMetricsService } from './wallet-login-metrics.service';

@Module({
  imports: [FeatureModule],
  controllers: [WalletLoginMetricsController],
  providers: [WalletLoginMetricsService],
  exports: [WalletLoginMetricsService],
})
export class WalletLoginMetricsModule {}
