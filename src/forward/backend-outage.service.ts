import { Injectable } from '@nestjs/common';

// When an upstream stopped answering, as its forward sees it
// (src/forward/upstream-wait.ts). The retry window is counted from here, not
// from the arrival of each request:
//
// - An outage starts with the first failed connection since the upstream last
//   answered anything.
// - Any answer of the upstream, also a 5xx, ends it; the next outage has the
//   whole window again.
// - A request that arrives during an outage waits only for what is left of the
//   window. After the window it makes its one attempt and gets the 503.
//
// The order of the events decides, not their times: an attempt remembers how
// many answers the upstream had given when it was sent, and its failure starts
// an outage only if none came since. So one connection that hangs up while
// other requests are answered leaves no start behind that outlives them.
// The start stays until the upstream answers a forwarded request.
//
// Each upstream has a state of its own, so an outage of one never shortens or
// starts the window of the other: BackendOutageService for BACKEND_URL and
// WalletOutageService for WALLET_API_URL.
export class UpstreamOutage {
  // A monotonic clock in milliseconds: a step of the wall clock neither
  // shortens nor stretches a window. Replaced by tests.
  now: () => number = () => performance.now();
  // The answers the upstream gave so far.
  answers = 0;
  private startedAt: number | null = null;

  answered(): void {
    this.answers += 1;
    this.startedAt = null;
  }

  // An attempt that was sent after `answersWhenSent` answers failed to connect
  // or lost its connection before a first answer byte.
  failed(answersWhenSent: number): void {
    if (this.startedAt === null && answersWhenSent === this.answers) this.startedAt = this.now();
  }

  // What is left of a window of `windowMs` for a request that arrived at
  // `arrivedAt`. The window never reaches beyond the request's own arrival plus
  // `windowMs`, so a request whose outage ended and began again is not asked
  // again without end.
  remainingMs(arrivedAt: number, windowMs: number): number {
    const from = Math.min(arrivedAt, this.startedAt ?? arrivedAt);
    return windowMs - (this.now() - from);
  }
}

@Injectable()
export class BackendOutageService extends UpstreamOutage {}

@Injectable()
export class WalletOutageService extends UpstreamOutage {}
