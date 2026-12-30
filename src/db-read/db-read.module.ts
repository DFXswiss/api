import { Module } from '@nestjs/common';
import { FeatureModule } from '../feature/feature.module';
import { DbReadService } from './db-read.service';

@Module({
  imports: [FeatureModule],
  providers: [DbReadService],
  exports: [DbReadService],
})
export class DbReadModule {}
