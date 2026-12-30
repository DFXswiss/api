import { DynamicModule, Global, Module } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { FeatureSelection } from '../feature/features';
import { FrontApiConfig } from './config';

// Values selected once at boot, before the application is created: the
// settings from the environment, the feature selection and the optional
// database connection (not yet connected). Every module reads them through
// these tokens.
export const FRONT_API_CONFIG = 'FRONT_API_CONFIG';
export const FEATURE_SELECTION = 'FEATURE_SELECTION';
export const DB_SOURCE = 'DB_SOURCE';

export interface BootValues {
  config: FrontApiConfig;
  featureSelection: FeatureSelection;
  dataSource: DataSource | null;
}

@Global()
@Module({})
export class BootModule {
  static register(values: BootValues): DynamicModule {
    const providers = [
      { provide: FRONT_API_CONFIG, useValue: values.config },
      { provide: FEATURE_SELECTION, useValue: values.featureSelection },
      { provide: DB_SOURCE, useValue: values.dataSource },
    ];
    return {
      module: BootModule,
      providers,
      exports: providers.map((provider) => provider.provide),
    };
  }
}
