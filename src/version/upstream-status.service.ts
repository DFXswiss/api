import { Inject, Injectable } from '@nestjs/common';
import { FRONT_API_CONFIG } from '../config/boot.module';
import { FrontApiConfig } from '../config/config';
import { UpstreamClient } from '../upstream/upstream-client';

export interface UpstreamCheck {
  name: string;
  url: string;
}

export interface UpstreamSeen {
  commit: string | null;
  startedAt: string | null;
  seenAt: number;
}

export interface UpstreamState {
  status: 'up' | 'down';
  commit: string | null;
  startedAt: string | null;
  seenAt: string | null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

// Background probe of each upstream's GET /version, reported under
// `upstreams` in this process's own /version. The /version request itself
// never waits on any of them.
@Injectable()
export class UpstreamStatusService {
  // Another upstream is one more entry here.
  readonly checks: UpstreamCheck[];
  readonly seen = new Map<string, UpstreamSeen>();

  constructor(
    @Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig,
    private readonly upstream: UpstreamClient,
  ) {
    this.checks = [
      { name: 'backend', url: config.backendUrl },
    ];
  }

  // `up` only while the last successful probe is at most UPSTREAM_STALE_MS old.
  upstreamStatus(now: number): Record<string, UpstreamState> {
    const upstreams: Record<string, UpstreamState> = {};
    for (const check of this.checks) {
      const seen = this.seen.get(check.name);
      const isFresh = seen !== undefined && now - seen.seenAt <= this.config.upstreamStaleMs;
      upstreams[check.name] = {
        status: isFresh ? 'up' : 'down',
        commit: seen?.commit ?? null,
        startedAt: seen?.startedAt ?? null,
        seenAt: seen ? new Date(seen.seenAt).toISOString() : null,
      };
    }
    return upstreams;
  }

  localVersion(): { commit: string | null; startedAt: string; upstreams: Record<string, UpstreamState> } {
    return { commit: this.config.commit, startedAt: this.config.startedAt, upstreams: this.upstreamStatus(Date.now()) };
  }

  async checkUpstream(check: UpstreamCheck): Promise<void> {
    try {
      const got = await this.upstream.getUpstreamJson(check.url, '/version');
      if (got.status !== 200) {
        console.error('upstream check', check.name, 'status', got.status);
        return;
      }
      const version = got.json ?? {};
      this.seen.set(check.name, {
        commit: stringOrNull(version.commit),
        startedAt: stringOrNull(version.startedAt),
        seenAt: Date.now(),
      });
    } catch (err) {
      console.error('upstream check', check.name, (err as Error).message);
    }
  }

  checkUpstreams(): Promise<void[]> {
    return Promise.all(this.checks.map((check) => this.checkUpstream(check)));
  }

  readonly timers: NodeJS.Timeout[] = [];

  startBackgroundChecks(): void {
    void this.checkUpstreams();
    const timer = setInterval(this.checkUpstreams.bind(this), this.config.upstreamCheckIntervalMs).unref();
    this.timers.push(timer);
  }

  // Graceful shutdown: no further probe starts.
  stopBackgroundChecks(): void {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
  }
}
