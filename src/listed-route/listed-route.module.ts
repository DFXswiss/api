import { Module } from '@nestjs/common';
import { DbReadModule } from '../db-read/db-read.module';
import { UpstreamModule } from '../upstream/upstream.module';
import { WalletLoginMetricsModule } from '../wallet-login-metrics/wallet-login-metrics.module';
import { CacheRefreshService } from './cache-refresh.service';
import { ListedRouteCacheService } from './listed-route-cache.service';
import { ListedRouteController } from './listed-route.controller';
import { SwaggerAllowlistService } from './swagger-allowlist.service';

@Module({
  imports: [UpstreamModule, DbReadModule, WalletLoginMetricsModule],
  controllers: [ListedRouteController],
  providers: [SwaggerAllowlistService, ListedRouteCacheService, CacheRefreshService],
  exports: [SwaggerAllowlistService, ListedRouteCacheService, CacheRefreshService],
})
export class ListedRouteModule {}
