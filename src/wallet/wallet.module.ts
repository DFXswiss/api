import { Module } from '@nestjs/common';
import { WalletForwardService } from './wallet-forward.service';

@Module({
  providers: [WalletForwardService],
  exports: [WalletForwardService],
})
export class WalletModule {}
