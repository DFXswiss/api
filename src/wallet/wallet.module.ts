import { Module } from '@nestjs/common';
import { WalletOutageService } from '../forward/backend-outage.service';
import { WalletForwardService } from './wallet-forward.service';

@Module({
  providers: [WalletForwardService, WalletOutageService],
  exports: [WalletForwardService],
})
export class WalletModule {}
