import { Inject, Injectable } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import * as http from 'http';
import { Server as NetServer, Socket } from 'net';
import { Duplex } from 'stream';
import { FRONT_API_CONFIG } from '../config/boot.module';
import { FrontApiConfig } from '../config/config';
import { maxResponseMs } from '../config/response-time';
import { DbReadService } from '../db-read/db-read.service';
import { DeadlineService } from '../deadline/deadline.service';
import { BackendForwardService } from '../forward/backend-forward.service';
import { applyCanonicalTarget, rejectInvalidPath } from '../http/request-target';
import { CacheRefreshService } from '../listed-route/cache-refresh.service';
import { SwaggerAllowlistService } from '../listed-route/swagger-allowlist.service';
import { FORWARDED_BACKEND, FORWARDED_WALLET, WAITED_BACKEND, WAITED_WALLET, listedEndpoint, recordRequestTime } from '../request-time/request-time';
import { UpstreamStatusService } from '../version/upstream-status.service';
import { isWalletPath, WalletForwardService } from '../wallet/wallet-forward.service';

// Makes the response close its connection: `Connection: close` wins over a
// connection header of the answer.
export function closeConnectionAfter(res: http.ServerResponse): void {
  const writeHead = res.writeHead.bind(res);
  res.writeHead = ((status: number, headers?: http.OutgoingHttpHeaders) =>
    writeHead(status, { ...headers, connection: 'close' })) as typeof res.writeHead;
}

// The HTTP server of this process. Its request listener runs before any Nest
// routing or parsing: wallet paths and every unlisted request are forwarded
// untouched from here. Only a known (listed) request gets a deadline, the
// maximum of its endpoint, and is handed to the Nest controllers.
@Injectable()
export class FrontServerService {
  readonly server: http.Server;

  constructor(
    @Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig,
    private readonly adapterHost: HttpAdapterHost,
    private readonly allowlist: SwaggerAllowlistService,
    private readonly deadline: DeadlineService,
    private readonly backendForward: BackendForwardService,
    private readonly walletForward: WalletForwardService,
    private readonly cacheRefresh: CacheRefreshService,
    private readonly upstreamStatus: UpstreamStatusService,
    private readonly dbRead: DbReadService,
  ) {
    this.server = http.createServer((req, res) => this.handleRequest(req, res));
    this.server.on('connection', (socket: Socket) => this.trackConnection(socket));
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
  }

  // Requests whose response has not closed yet, and the time of the last
  // request start or end: the graceful shutdown waits for a quiet window.
  inFlight = 0;
  lastActivityAt = 0;
  // Set by the graceful shutdown: every response from then on carries
  // `Connection: close`, so no client reuses its connection.
  draining = false;

  // Every open connection with its requests in flight and the bytes it had
  // read when its last response closed or, if later, its last request body
  // ended (-1: no request yet). Only a connection
  // that served a request and has not received a byte since is idle; a
  // connection accepted a moment ago, whose request is not parsed yet, is not.
  readonly connections = new Map<Socket, { active: number; bytesAtIdle: number }>();

  // Closes the idle connections (graceful shutdown). Unlike
  // http.Server.closeIdleConnections() it leaves a connection alone that has not
  // sent its first request yet or has request bytes waiting, and one whose end
  // was sent already: it closes itself (discardRestAfterAnswer).
  closeIdleConnections(): void {
    for (const [socket, state] of this.connections) {
      if (state.active === 0 && state.bytesAtIdle === socket.bytesRead && !socket.writableEnded) socket.destroy();
    }
  }

  // Stops listening without http.Server.close(), which would also destroy
  // connections it counts as idle (a just-accepted one among them). It runs in
  // the check phase, right after the poll phase accepted every connection that
  // was waiting; the 'close' event follows once every connection has ended.
  stopListening(): void {
    setImmediate(() => NetServer.prototype.close.call(this.server));
  }

  private trackConnection(socket: Socket): void {
    this.connections.set(socket, { active: 0, bytesAtIdle: -1 });
    socket.on('close', () => this.connections.delete(socket));
  }

  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const requestTime = recordRequestTime(req, res);
    const connection = this.connections.get(req.socket) as { active: number; bytesAtIdle: number };
    connection.active += 1;
    this.inFlight += 1;
    this.lastActivityAt = Date.now();
    res.on('close', () => {
      connection.active -= 1;
      connection.bytesAtIdle = req.socket.bytesRead;
      this.inFlight -= 1;
      this.lastActivityAt = Date.now();
    });
    // The rest of a request body may arrive after its answer; it is no new
    // request, so the connection is idle once the body ended.
    req.on('end', () => {
      connection.bytesAtIdle = req.socket.bytesRead;
    });
    if (this.draining) closeConnectionAfter(res);
    // The path check comes before any routing decision: an unsafe target is a
    // local 400 and is never forwarded.
    if (!applyCanonicalTarget(req)) {
      rejectInvalidPath(res);
      return;
    }
    if (isWalletPath(req.url as string)) {
      requestTime.endpoint = FORWARDED_WALLET;
      // Only a request that really waits for the wallet upstream is judged
      // under the row of its wait.
      this.walletForward.proxyWallet(req, res, () => {
        requestTime.endpoint = WAITED_WALLET;
      });
      return;
    }
    if (!this.allowlist.isKnownLocalRequest(req)) {
      requestTime.endpoint = FORWARDED_BACKEND;
      // Only a request that really waits for the backend is judged under the
      // row of the wait.
      this.backendForward.proxy(req, res, () => {
        requestTime.endpoint = WAITED_BACKEND;
      });
      return;
    }
    requestTime.endpoint = listedEndpoint(req);
    this.deadline.attachResponseBudget(req, res, maxResponseMs(requestTime.endpoint));
    this.adapterHost.httpAdapter.getInstance()(req, res);
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    // An unsafe upgrade target is closed locally and never tunnelled.
    if (!applyCanonicalTarget(req)) {
      socket.destroy();
      return;
    }
    if (isWalletPath(req.url as string)) {
      if (!socket.destroyed) socket.destroy();
      return;
    }
    if (this.allowlist.isKnownLocalRequest(req)) {
      if (!socket.destroyed) socket.destroy();
      return;
    }
    this.backendForward.tunnel(req, socket, head);
  }

  boot(): void {
    this.server.listen(this.config.port, this.config.bind, () => {
      console.log(`front-api listening on ${this.config.bind}:${this.config.port}`);
      this.dbRead.startBackgroundRefresh();
      this.cacheRefresh.startBackgroundRefresh();
      this.upstreamStatus.startBackgroundChecks();
    });
  }

  maybeExitAfterBoot(): boolean {
    if (process.env.FRONT_API_EXIT_AFTER_BOOT !== '1') return false;
    this.server.once('listening', () => {
      setTimeout(() => process.exit(0), 200);
    });
    this.server.once('error', () => process.exit(1));
    return true;
  }
}
