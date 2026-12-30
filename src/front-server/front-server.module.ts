import { Module } from '@nestjs/common';
import { DbReadModule } from '../db-read/db-read.module';
import { DeadlineModule } from '../deadline/deadline.module';
import { ForwardModule } from '../forward/forward.module';
import { ListedRouteModule } from '../listed-route/listed-route.module';
import { VersionModule } from '../version/version.module';
import { WalletModule } from '../wallet/wallet.module';
import { FrontServerService } from './front-server.service';

@Module({
  imports: [DeadlineModule, ForwardModule, WalletModule, VersionModule, ListedRouteModule, DbReadModule],
  providers: [FrontServerService],
  exports: [FrontServerService],
})
export class FrontServerModule {}
