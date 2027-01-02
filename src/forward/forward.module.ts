import { Module } from '@nestjs/common';
import { UpstreamModule } from '../upstream/upstream.module';
import { BackendForwardService } from './backend-forward.service';
import { BackendOutageService } from './backend-outage.service';

@Module({
  imports: [UpstreamModule],
  providers: [BackendForwardService, BackendOutageService],
  exports: [BackendForwardService, BackendOutageService],
})
export class ForwardModule {}
