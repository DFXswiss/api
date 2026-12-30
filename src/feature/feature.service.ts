import { Inject, Injectable } from '@nestjs/common';
import { FEATURE_SELECTION } from '../config/boot.module';
import { createFeatureAccessor, FeatureSelection } from './features';

// The feature switches selected at boot (FEATURE_ENV). Code reads a switch
// only through isFeatureEnabled, never a file directly.
@Injectable()
export class FeatureService {
  readonly featureEnv: string | null;
  readonly isFeatureEnabled: (name: string) => boolean;

  constructor(@Inject(FEATURE_SELECTION) selection: FeatureSelection) {
    this.featureEnv = selection.env;
    this.isFeatureEnabled = createFeatureAccessor(selection.config);
  }
}
