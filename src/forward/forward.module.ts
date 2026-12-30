import { Module } from '@nestjs/common';
import { BackendForwardService } from './backend-forward.service';

@Module({
  providers: [BackendForwardService],
  exports: [BackendForwardService],
})
export class ForwardModule {}
