import { Module } from '@nestjs/common';
import { BackendForwardService } from './backend-forward.service';
import { BackendOutageService } from './backend-outage.service';

@Module({
  providers: [BackendForwardService, BackendOutageService],
  exports: [BackendForwardService],
})
export class ForwardModule {}
