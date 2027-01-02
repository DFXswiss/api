import * as http from 'http';
import { containSend } from '../http/forward-send';
import { UpstreamOutage } from './backend-outage.service';

// The wait of a forwarded request for an upstream that is away, shared by the
// forward to BACKEND_URL (src/forward/backend-forward.service.ts) and the one
// to WALLET_API_URL (src/wallet/wallet-forward.service.ts). Each forward has
// one UpstreamWait with the outage state of its upstream, and one RequestWait
// per request. What is the same for both stands here:
//
// - which request may be sent again at all (a GET, HEAD or OPTIONS without a
//   body) and which failure is one of the connection;
// - the window, counted from the start of the outage
//   (src/forward/backend-outage.service.ts), the backoff inside it and the last
//   attempt at its end;
// - the bound on the requests that wait at the same time;
// - the one place an attempt is sent to an upstream (RequestWait.send);
// - whether the connection of an attempt was ever made, and which failure
//   starts an outage;
// - the line every wait logs when it ends.
//
// What differs stays with each forward: which request it sends again after a
// connection that was made and closed, and how it answers.

const RETRY_FIRST_DELAY_MS = 100;
const RETRY_MAX_DELAY_MS = 1000;
const RETRYABLE_METHODS = ['GET', 'HEAD', 'OPTIONS'];
// How many forwarded requests may wait for one upstream at the same time. A
// waiting request holds its client connection and one timer and makes at most
// one attempt per second, so 100 of them are at most 100 connection attempts
// per second against an upstream that is down, and at most 100 bodyless reads
// within one second for the upstream that is back. A request beyond the bound
// gets the 503 at once.
export const RETRY_MAX_WAITING = 100;
// Node's own connect timeout over several addresses; every other `ERR_` code
// is an error of this process.
const CONNECT_TIMEOUT_CODE = 'ERR_SOCKET_CONNECTION_TIMEOUT';

// Whether the connection to the upstream itself failed: it was refused, reset,
// timed out, its host or network cannot be reached, or its name does not
// resolve. No connection failure: a request Node could not build or send
// (`ERR_`, or no code at all) and bytes of the upstream that are no answer
// (`HPE_`).
export function isConnectionFailure(err: NodeJS.ErrnoException): boolean {
  const code = err.code ?? '';
  if (code === CONNECT_TIMEOUT_CODE) return true;
  return code !== '' && !code.startsWith('ERR_') && !code.startsWith('HPE_');
}

export function hasRequestBody(req: http.IncomingMessage): boolean {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const length = req.headers['content-length'];
  return length !== undefined && length !== '0';
}

export function isRetryableForward(req: http.IncomingMessage): boolean {
  return RETRYABLE_METHODS.includes(req.method as string) && !hasRequestBody(req);
}

// The first two path segments of a forwarded request, for its log line: they
// tell the upstream area apart and carry no id or secret of the path.
export function logRoute(path: string): string {
  return path.split('?')[0].split('/').slice(0, 3).join('/');
}

// Wait before retry number `attempt` + 1: 100, 200, 400, 800 ms, then 1000 ms.
export function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_MAX_DELAY_MS, RETRY_FIRST_DELAY_MS * 2 ** attempt);
}

// One attempt of a forwarded request, as its connection tells it.
export interface UpstreamAttempt {
  // The bytes the upstream sent on this attempt's connection since the attempt
  // got it: a reused connection has read those of earlier answers.
  answerBytes(): number;
  // Whether this attempt's connection was ever made: a kept connection that is
  // used again was, a new one is once its socket connects. An attempt that
  // fails before it has a socket made none.
  isConnected(): boolean;
  // The attempt failed with `err`; `isClientGone` when the client cut it by
  // leaving.
  failed(err: NodeJS.ErrnoException, isClientGone: boolean): void;
}

// An attempt that was sent, with its request.
export interface SentAttempt extends UpstreamAttempt {
  request: http.ClientRequest;
}

// The wait of one forwarded request. A request waits once it has a retry
// pending; only then it takes a place among the waiting requests and is judged
// under the row of the wait. The resend at once on a new connection is no wait.
export class RequestWait {
  // When the request arrived, on the clock of the outage.
  readonly startedAt: number;
  private attempt = 0;
  private isLastAttempt = false;
  // A request waits from its first pending retry until it is answered, fails
  // for good or its client goes away.
  private isWaiting = false;
  private waitStartedAt = 0;

  constructor(
    private readonly upstream: UpstreamWait,
    private readonly method: string | undefined,
    private readonly route: string,
    // Called once, when the request begins to wait for the upstream, so the
    // caller can judge its time under the row of the wait.
    private readonly onWait?: () => void,
  ) {
    this.startedAt = upstream.outage.now();
  }

  // The time since the request arrived, for its log line.
  ageMs(): number {
    return Math.round(this.upstream.outage.now() - this.startedAt);
  }

  private canWait(): boolean {
    if (this.isWaiting) return true;
    if (this.upstream.waiting >= RETRY_MAX_WAITING) {
      console.warn(`${this.upstream.log} warn: too many requests wait for ${this.upstream.name}, not sent again`, this.method, this.route);
      return false;
    }
    this.isWaiting = true;
    this.waitStartedAt = this.upstream.outage.now();
    this.upstream.waiting += 1;
    this.onWait?.();
    return true;
  }

  // Every wait is logged once, when it ends, with the time it took.
  end(): void {
    if (!this.isWaiting) return;
    this.isWaiting = false;
    this.upstream.waiting -= 1;
    const waitedMs = Math.round(this.upstream.outage.now() - this.waitStartedAt);
    console.warn(`${this.upstream.log} warn: waited for ${this.upstream.name}`, this.method, this.route, `${waitedMs}ms`);
  }

  // Any answer of the upstream ends an outage, and the wait of this request.
  private answered(): void {
    this.upstream.outage.answered();
    this.end();
  }

  // How long the request waits before it is sent again after a failed
  // connection, or null when it is not sent again: the window is over, the
  // attempt that failed was the last one, or no place to wait is free.
  // The window is counted from the start of the outage: a request that arrives
  // later waits only for what is left of it, and after it the request gets the
  // 503 after this one attempt.
  // The attempt at the end of the window is the last one, also when its timer
  // fires a moment early.
  nextDelayMs(windowMs: number): number | null {
    const remainingMs = this.upstream.outage.remainingMs(this.startedAt, windowMs);
    if (remainingMs <= 0 || this.isLastAttempt || !this.canWait()) return null;
    const waitMs = Math.min(retryDelayMs(this.attempt), remainingMs);
    this.isLastAttempt = waitMs === remainingMs;
    this.attempt += 1;
    return waitMs;
  }

  // Makes one attempt of the request: the one place a forwarded request is
  // sent to an upstream, whichever it is. The attempt is contained
  // (src/http/forward-send.ts) and followed, and any answer to it ends the
  // outage and the wait before `onAnswer` gets it. The caller sends the body
  // (or ends the request) and decides what a failure means.
  send(opts: http.RequestOptions, onAnswer: (up: http.IncomingMessage) => void): SentAttempt {
    const sent = http.request(opts, (up) => {
      this.answered();
      onAnswer(up);
    });
    containSend(sent);
    return { request: sent, ...this.follow(sent) };
  }

  // Follows one attempt. It leaves nothing on a connection of the upstream: its
  // one listener is set only on a socket that still connects, and taken off
  // when the attempt ends.
  private follow(sent: http.ClientRequest): UpstreamAttempt {
    let answerBytes = (): number => 0;
    let isConnected = false;
    // The answers the upstream had given when this attempt was sent: its
    // failure starts an outage only if none came since.
    const answersWhenSent = this.upstream.outage.answers;
    sent.on('socket', (socket) => {
      const readBefore = socket.bytesRead;
      answerBytes = () => socket.bytesRead - readBefore;
      isConnected = !socket.connecting;
      // A kept connection is connected already: a listener for its connect
      // would never run and would stay on it, one more with every request.
      if (isConnected) return;
      const onConnect = (): void => {
        isConnected = true;
      };
      socket.once('connect', onConnect);
      // An attempt that ends before its connect leaves no listener behind.
      sent.once('close', () => socket.removeListener('connect', onConnect));
    });
    return {
      answerBytes: () => answerBytes(),
      isConnected: () => isConnected,
      failed: (err, isClientGone) => {
        // A failed connection of the upstream may be the start of an outage.
        // Not one the client cut by leaving, not one that had an answer byte,
        // and not a kept connection that closed while it was idle, which an
        // upstream that is up does too.
        const isUpstreamAway = !isClientGone && !sent.reusedSocket && answerBytes() === 0 && isConnectionFailure(err);
        if (isUpstreamAway) this.upstream.outage.failed(answersWhenSent);
      },
    };
  }
}

// The wait for one upstream: its outage state and the requests that wait for it
// now (RETRY_MAX_WAITING). `log` starts its log lines and `name` names the
// upstream in them.
export class UpstreamWait {
  waiting = 0;

  constructor(
    readonly outage: UpstreamOutage,
    readonly log: string,
    readonly name: string,
  ) {}

  request(method: string | undefined, route: string, onWait?: () => void): RequestWait {
    return new RequestWait(this, method, route, onWait);
  }
}
