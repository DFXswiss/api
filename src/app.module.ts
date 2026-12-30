import { DynamicModule, Module } from '@nestjs/common';
import { BootModule, BootValues } from './config/boot.module';
import { DbReadModule } from './db-read/db-read.module';
import { DeadlineModule } from './deadline/deadline.module';
import { FeatureModule } from './feature/feature.module';
import { ForwardModule } from './forward/forward.module';
import { FrontServerModule } from './front-server/front-server.module';
import { ListedRouteModule } from './listed-route/listed-route.module';
import { ShutdownModule } from './shutdown/shutdown.module';
import { UpstreamModule } from './upstream/upstream.module';
import { VersionModule } from './version/version.module';
import { WalletModule } from './wallet/wallet.module';
import { WalletLoginMetricsModule } from './wallet-login-metrics/wallet-login-metrics.module';

// One module per concern. VersionModule comes before ListedRouteModule so
// GET /version is routed before the listed-route catch-all.
@Module({})
export class AppModule {
  static register(values: BootValues): DynamicModule {
    return {
      module: AppModule,
      imports: [
        BootModule.register(values),
        FeatureModule,
        DeadlineModule,
        UpstreamModule,
        VersionModule,
        DbReadModule,
        WalletLoginMetricsModule,
        ListedRouteModule,
        ForwardModule,
        WalletModule,
        FrontServerModule,
        ShutdownModule,
      ],
    };
  }
}
