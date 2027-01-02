import { Inject, Injectable } from '@nestjs/common';
import { FRONT_API_CONFIG } from '../config/boot.module';
import { FrontApiConfig } from '../config/config';
import { UpstreamClient } from '../upstream/upstream-client';

// The path this process asks to learn whether the backend answers again: the
// one the check of the upstream status reads too
// (src/version/upstream-status.service.ts).
export const BACKEND_PROBE_PATH = '/version';
// While reads are held, the backend is asked once in this time.
export const BACKEND_PROBE_INTERVAL_MS = 1000;
// The reads that were held are sent in their order of arrival, this many at
// once and the next ones after the pause: 100 held reads are sent within one
// second, as 100 waiting requests were before.
export const BACKEND_RELEASE_BATCH = 10;
export const BACKEND_RELEASE_INTERVAL_MS = 100;

// A read that is held: `send` sends it, and is told whether it belongs to the
// first reads sent after the backend answered again.
export interface HeldRead {
  send: (isCanary: boolean) => void;
}

// When the upstream HTTP backend stopped answering, as the forward sees it
// (src/forward/backend-forward.service.ts). The retry window is counted from
// here, not from the arrival of each request:
//
// - An outage starts with the first failed connection since the backend last
//   answered anything.
// - Any answer of the backend to a forwarded request, also a 5xx, ends it; the
//   next outage has the whole window again. Only while the backend is known to
//   be away (below) a 5xx leaves the outage as it is.
// - A request that arrives during an outage waits only for what is left of the
//   window. After the window it makes its one attempt and gets the 503.
//
// The order of the events decides, not their times: an attempt remembers how
// many answers the backend had given when it was sent, and its failure starts
// an outage only if none came since. So one connection that hangs up while
// other requests are answered leaves no start behind that outlives them.
// The start stays until the backend answers a forwarded request.
//
// The backend is known to be away (rule of 2027-01-02): the failed connection
// that starts an outage is followed at once by one probe, a GET of
// BACKEND_PROBE_PATH on a new connection with the deadline of the background
// requests. Only when that probe fails is the backend away. A probe is good
// when it is answered with 200 and a JSON body that holds a string
// `startedAt`; every other answer, also a 502, 503 or 504, a 200 without that
// body, a failed connection and the deadline are a failed probe.
// - While the backend is away the forward holds every GET, HEAD and OPTIONS
//   without a body instead of sending it, in the order of arrival, and the
//   probe is repeated once in BACKEND_PROBE_INTERVAL_MS while a read is held.
//   Nobody held: no probe.
// - The first good probe ends the state, and so does an answer below 500 to a
//   forwarded request. A forwarded 5xx neither starts nor ends it.
// - The held reads are then sent in their order, BACKEND_RELEASE_BATCH at once
//   and the next ones every BACKEND_RELEASE_INTERVAL_MS. The first ones are
//   the canary: when the connection of one of them fails before the backend
//   answered anything, the backend is away again and what is still held stays
//   held.
// No switch and no environment value.
@Injectable()
export class BackendOutageService {
  // A monotonic clock in milliseconds: a step of the wall clock neither
  // shortens nor stretches a window. Replaced by tests.
  now: () => number = () => performance.now();
  // The answers the backend gave so far.
  answers = 0;
  // The backend is known to be away: bodyless reads are held.
  isAway = false;
  private isAwayLogged = false;
  private startedAt: number | null = null;
  private readonly held: HeldRead[] = [];
  private isProbing = false;
  private probedAt = 0;
  private probeTimer: NodeJS.Timeout | undefined;
  private releaseTimer: NodeJS.Timeout | undefined;
  private isStopped = false;

  constructor(
    @Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig,
    private readonly upstream: UpstreamClient,
  ) {}

  // The reads that are held now.
  get holding(): number {
    return this.held.length;
  }

  // The backend answered a forwarded request with `status`.
  answered(status: number): void {
    this.answers += 1;
    if (this.isAway && status >= 500) return;
    this.startedAt = null;
    if (this.isAway) this.back();
  }

  // An attempt that was sent after `answersWhenSent` answers failed to connect
  // or lost its connection before a first answer byte. `isCanary`: it was the
  // first attempt of one of the first reads sent after the backend answered
  // again.
  failed(answersWhenSent: number, isCanary: boolean): void {
    if (answersWhenSent !== this.answers) return;
    if (this.startedAt === null) {
      this.startedAt = this.now();
      this.probe();
      return;
    }
    if (isCanary && !this.isAway) this.away();
  }

  // What is left of a window of `windowMs` for a request that arrived at
  // `arrivedAt`. The window never reaches beyond the request's own arrival plus
  // `windowMs`, so a request whose outage ended and began again is not asked
  // again without end.
  remainingMs(arrivedAt: number, windowMs: number): number {
    const from = Math.min(arrivedAt, this.startedAt ?? arrivedAt);
    return windowMs - (this.now() - from);
  }

  // Holds a read behind those that are held already.
  hold(send: HeldRead['send']): HeldRead {
    const read = { send };
    this.held.push(read);
    this.logAway();
    this.probeLater();
    return read;
  }

  // Takes a read out that is still held: its client left or its window ended.
  leave(read: HeldRead): void {
    const at = this.held.indexOf(read);
    if (at === -1) return;
    this.held.splice(at, 1);
    if (this.held.length > 0) return;
    // Nobody waits: no probe and nothing to send.
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    clearTimeout(this.releaseTimer);
  }

  // Graceful shutdown: no further probe starts. A read that is still held
  // keeps its place until its window or the grace of the shutdown ends.
  stop(): void {
    this.isStopped = true;
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
  }

  private away(): void {
    this.isAway = true;
    clearTimeout(this.releaseTimer);
    this.logAway();
    this.probeLater();
  }

  // One line for each time the backend is away, written once a read is held:
  // a state that holds nobody leaves no line.
  private logAway(): void {
    if (this.isAwayLogged || this.held.length === 0) return;
    this.isAwayLogged = true;
    console.warn('proxy warn: the backend is away, bodyless reads are held');
  }

  private back(): void {
    this.isAway = false;
    this.isAwayLogged = false;
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    if (this.held.length > 0) console.warn('proxy warn: the backend answers again, held reads are sent', this.held.length);
    this.release(true);
  }

  private release(isCanary: boolean): void {
    for (const read of this.held.splice(0, BACKEND_RELEASE_BATCH)) read.send(isCanary);
    if (this.held.length === 0) return;
    const releaseNext = (): void => this.release(false);
    this.releaseTimer = setTimeout(releaseNext, BACKEND_RELEASE_INTERVAL_MS);
    this.releaseTimer.unref();
  }

  // One probe at a time, whoever asks for it and however many reads are held.
  private probe(): void {
    if (this.isProbing || this.isStopped) return;
    this.isProbing = true;
    this.probedAt = this.now();
    void this.upstream
      .getUpstreamJson(this.config.backendUrl, BACKEND_PROBE_PATH, true)
      .then(
        (got) => got.status === 200 && typeof got.json?.startedAt === 'string',
        () => false,
      )
      .then((isBack) => {
        this.isProbing = false;
        this.probed(isBack);
      });
  }

  private probed(isBack: boolean): void {
    if (isBack) {
      if (this.isAway) this.back();
      return;
    }
    // A forwarded answer ended the outage while the probe was on its way.
    if (this.startedAt === null) return;
    if (this.isAway) this.probeLater();
    else this.away();
  }

  // The next probe, BACKEND_PROBE_INTERVAL_MS after the last one, while a read
  // is held.
  private probeLater(): void {
    if (this.held.length === 0 || this.probeTimer !== undefined || this.isProbing || this.isStopped) return;
    const waitMs = BACKEND_PROBE_INTERVAL_MS - (this.now() - this.probedAt);
    if (waitMs <= 0) {
      this.probe();
      return;
    }
    const probeAgain = (): void => {
      this.probeTimer = undefined;
      this.probe();
    };
    this.probeTimer = setTimeout(probeAgain, waitMs);
    this.probeTimer.unref();
  }
}
