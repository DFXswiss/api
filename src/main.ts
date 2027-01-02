import { INestApplication } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { createFrontApi } from './app';
import { openDataSource } from './db-read/data-source';
import { FeatureSelection, selectFeatureConfig } from './feature/features';
import { describeNoRepeatPaths, NO_REPEAT_PATHS_ENV, parseNoRepeatPaths } from './forward/no-repeat-paths';
import { FrontServerService } from './front-server/front-server.service';
import { ShutdownService } from './shutdown/shutdown.service';

// Process entry: the boot checks, then create the application and listen.
export async function bootstrap(): Promise<INestApplication> {
  if (!process.env.BACKEND_URL) {
    console.error('BACKEND_URL required');
    process.exit(1);
  }
  // Feature switches are selected once here, at boot. FEATURE_ENV unset keeps
  // every feature off; an unknown value stops the boot.
  let featureSelection: FeatureSelection;
  try {
    featureSelection = selectFeatureConfig(process.env.FEATURE_ENV);
  } catch (err) {
    console.error('feature config:', (err as Error).message);
    process.exit(1);
  }
  console.log(featureSelection.env === null ? 'feature config: FEATURE_ENV unset, every feature off' : 'feature config: ' + featureSelection.env);

  // The forwarded reads that must not run twice come from the deployment
  // configuration. A malformed entry stops the boot; without the value every
  // GET and HEAD counts as listed, and one line says so.
  try {
    console.log(describeNoRepeatPaths(parseNoRepeatPaths(process.env.BACKEND_NO_REPEAT_PATHS)));
  } catch (err) {
    console.error(NO_REPEAT_PATHS_ENV + ':', (err as Error).message);
    process.exit(1);
  }

  // Creating the database connection opens no connection; it connects in the
  // background only while a database route is switched on (DbReadService).
  let dataSource: DataSource | null;
  try {
    dataSource = openDataSource();
  } catch (err) {
    console.error('db init failed:', (err as Error).message);
    process.exit(1);
  }

  const app = await createFrontApi({ featureSelection, dataSource });
  const frontServer = app.get(FrontServerService);
  frontServer.maybeExitAfterBoot();
  frontServer.boot();
  // SIGTERM/SIGINT drain the open requests instead of being ignored (node runs
  // as PID 1 in the image, which has no default handler for them).
  app.get(ShutdownService).install();
  return app;
}

if (require.main === module) {
  void bootstrap();
}
