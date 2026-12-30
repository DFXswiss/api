import { Inject, Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { DB_SOURCE, FRONT_API_CONFIG } from '../config/boot.module';
import { FrontApiConfig } from '../config/config';
import { FeatureService } from '../feature/feature.service';
import { DB_ROUTES, DbRouteSelection, selectDbRoutes } from './db-routes';

export const DB_MASTER_DATA_FEATURE = 'dbMasterData';

export interface DbSnapshot {
  body: Buffer;
  readAt: number;
}

// The database routes (/v1/country, /v1/language) behind the feature
// dbMasterData and the list FRONT_API_DB_ROUTES. Each switched-on route keeps
// the serialized body of its last successful read in memory; a background
// timer re-reads it every FRONT_API_DB_REFRESH_MS. A request never waits on
// the database: it gets that body while it is at most CACHE_TTL_MS old, or
// 503 `not served` (src/listed-route/listed-route.controller.ts).
@Injectable()
export class DbReadService {
  readonly selection: DbRouteSelection;
  readonly snapshots = new Map<string, DbSnapshot>();
  refreshing = false;
  // Set by stopBackgroundRefresh (graceful shutdown): no further read starts.
  stopped = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig,
    @Inject(DB_SOURCE) public dataSource: DataSource | null,
    features: FeatureService,
  ) {
    this.selection = selectDbRoutes(features.isFeatureEnabled(DB_MASTER_DATA_FEATURE), dataSource !== null, config.dbRoutes);
  }

  get routes(): string[] {
    return this.selection.routes;
  }

  servesPath(path: string): boolean {
    return this.routes.includes(path);
  }

  // The body of the last successful read, or null when there is none or it is
  // older than CACHE_TTL_MS.
  freshBody(path: string, now = Date.now()): Buffer | null {
    const snapshot = this.snapshots.get(path);
    if (!snapshot) return null;
    if (now - snapshot.readAt > this.config.cacheTtlMs) return null;
    return snapshot.body;
  }

  // One background pass: connect when not yet connected, then read every
  // switched-on route. A failed connect or read keeps the previous body.
  async refresh(): Promise<void> {
    const dataSource = this.dataSource;
    if (this.stopped || this.refreshing || !dataSource || this.routes.length === 0) return;
    this.refreshing = true;
    try {
      if (!dataSource.isInitialized) await dataSource.initialize();
      for (const path of this.routes) {
        try {
          const dtos = await DB_ROUTES[path].read(dataSource);
          this.snapshots.set(path, { body: Buffer.from(JSON.stringify(dtos)), readAt: Date.now() });
        } catch (err) {
          console.error('db read', path, (err as Error).message);
        }
      }
    } catch (err) {
      console.error('db connect', (err as Error).message);
    } finally {
      this.refreshing = false;
    }
    // A read that was running when the drain began closes the pool itself, so
    // a connect that finished after the stop leaves no connection open.
    if (this.stopped) await this.closePool();
  }

  describe(): string {
    const ignored = this.selection.ignored.length > 0 ? '; ignored ' + this.selection.ignored.join(',') : '';
    if (this.routes.length === 0) return 'db routes: none (' + this.selection.reason + ')' + ignored;
    return 'db routes: ' + this.routes.join(',') + ignored;
  }

  startBackgroundRefresh(): void {
    console.log(this.describe());
    if (this.routes.length === 0) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.config.dbRefreshMs).unref();
  }

  // Graceful shutdown (src/shutdown/): stop the background read and close the
  // connection pool. A read that is still running closes the pool when it ends.
  stopBackgroundRefresh(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.refreshing) return Promise.resolve();
    return this.closePool();
  }

  private async closePool(): Promise<void> {
    const dataSource = this.dataSource;
    if (!dataSource || !dataSource.isInitialized) return;
    try {
      await dataSource.destroy();
    } catch (err) {
      console.error('db close', (err as Error).message);
    }
  }
}
