import { Module } from '@nestjs/common';
import { UpstreamModule } from '../upstream/upstream.module';
import { UpstreamStatusService } from './upstream-status.service';
import { VersionController } from './version.controller';

@Module({
  imports: [UpstreamModule],
  controllers: [VersionController],
  providers: [UpstreamStatusService],
  exports: [UpstreamStatusService],
})
export class VersionModule {}
