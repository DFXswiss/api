import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter } from 'events';
import { FRONT_API_CONFIG } from '../config/boot.module';
import { FrontApiConfig } from '../config/config';
import { DbReadService } from '../db-read/db-read.service';
import { BackendOutageService } from '../forward/backend-outage.service';
import { FrontServerService } from '../front-server/front-server.service';
import { CacheRefreshService } from '../listed-route/cache-refresh.service';
import { UpstreamStatusService } from '../version/upstream-status.service';
import { WalletForwardService } from '../wallet/wallet-forward.service';

export const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'];
// The process exits once no request has been in flight for this long.
export const SHUTDOWN_QUIET_MS = 100;
// How often the drain checks the quiet window, closes idle connections and
// ends event streams that started during the drain.
const SHUTDOWN_TICK_MS = 20;

// Graceful shutdown on SIGTERM/SIGINT for a single instance: the listener
// stays open and new requests are still served, but every response carries
// `Connection: close` and idle keep-alive connections are closed. Background
// refresh and probes stop, also the probe of a backend that is away
// (src/forward/backend-outage.service.ts), the database read stops and its connection pool
// closes, open wallet event streams end cleanly. The process
// exits 0 once no request has been in flight for SHUTDOWN_QUIET_MS, or when
// SHUTDOWN_GRACE_MS runs out (what is left is cut, exit 0 as well). A second
// signal exits at once with 1.
@Injectable()
export class ShutdownService {
  private shuttingDown = false;
  // Replaced by tests; the process exits through it.
  exit: (code: number) => void = (code) => process.exit(code);

  constructor(
    @Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig,
    private readonly frontServer: FrontServerService,
    private readonly cacheRefresh: CacheRefreshService,
    private readonly upstreamStatus: UpstreamStatusService,
    private readonly walletForward: WalletForwardService,
    private readonly dbRead: DbReadService,
    private readonly backendOutage: BackendOutageService,
  ) {}

  install(proc: EventEmitter = process): void {
    for (const signal of SHUTDOWN_SIGNALS) proc.on(signal, () => this.onSignal(signal));
  }

  onSignal(signal: string): void {
    if (this.shuttingDown) {
      console.error('shutdown: second', signal, 'received, exit now');
      this.exit(1);
      return;
    }
    this.shuttingDown = true;
    void this.shutdown(signal);
  }

  shutdown(signal: string): Promise<void> {
    const started = Date.now();
    const grace = this.config.shutdownGraceMs;
    const front = this.frontServer;
    const server = front.server;
    console.error('shutdown:', signal, 'received, draining, grace', grace + 'ms');
    front.draining = true;
    front.lastActivityAt = started;
    this.cacheRefresh.stopBackgroundRefresh();
    this.upstreamStatus.stopBackgroundChecks();
    this.backendOutage.stop();
    void this.dbRead.stopBackgroundRefresh();
    let streams = this.walletForward.endStreams();
    front.closeIdleConnections();
    return new Promise((resolve) => {
      let closing = false;
      const finish = (forced: boolean): void => {
        clearInterval(tick);
        clearTimeout(deadline);
        server.off('close', onClosed);
        if (forced) server.closeAllConnections();
        const how = forced ? 'grace expired, open connections cut' : 'quiet, all requests finished';
        console.error('shutdown:', how, 'after', Date.now() - started + 'ms,', streams, 'event stream(s) ended');
        this.exit(0);
        resolve();
      };
      const onClosed = (): void => finish(false);
      const tick = setInterval(() => {
        streams += this.walletForward.endStreams();
        front.closeIdleConnections();
        // Quiet: the listener closes only now, and the process exits only once
        // every connection has ended (each response carries Connection: close),
        // so a connection accepted in the last moment is still answered.
        if (!closing && front.inFlight === 0 && Date.now() - front.lastActivityAt >= SHUTDOWN_QUIET_MS) {
          closing = true;
          server.once('close', onClosed);
          front.stopListening();
        }
      }, SHUTDOWN_TICK_MS);
      const deadline = setTimeout(() => finish(true), grace);
    });
  }
}
