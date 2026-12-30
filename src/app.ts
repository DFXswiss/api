import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { DataSource } from 'typeorm';
import { AppModule } from './app.module';
import { readConfig } from './config/config';
import { FeatureSelection } from './feature/features';

export interface FrontApiOptions {
  featureSelection: FeatureSelection;
  dataSource: DataSource | null;
}

// Creates and initialises the application without listening. The HTTP
// server is FrontServerService.server; Nest's own adapter server is never
// started. Nothing Express or Nest would add on its own reaches a response:
// no body parser, no x-powered-by, no ETag, and forwarded requests never
// enter Nest at all.
export async function createFrontApi(options: FrontApiOptions): Promise<INestApplication> {
  const adapter = new ExpressAdapter();
  adapter.getInstance().disable('x-powered-by');
  adapter.getInstance().disable('etag');
  const app = await NestFactory.create(
    AppModule.register({ config: readConfig(), featureSelection: options.featureSelection, dataSource: options.dataSource }),
    adapter,
    { bodyParser: false, logger: ['error', 'warn'], abortOnError: false },
  );
  await app.init();
  return app;
}
