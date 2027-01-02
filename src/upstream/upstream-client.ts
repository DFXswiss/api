import { Inject, Injectable } from '@nestjs/common';
import * as http from 'http';
import { URL } from 'url';
import { FRONT_API_CONFIG } from '../config/boot.module';
import { backendPortFor, FrontApiConfig } from '../config/config';

export interface UpstreamJson {
  status: number | undefined;
  // Parsed upstream JSON of any shape.
  json: any;
  empty: boolean;
}

// Absolute deadline from the call, not socket inactivity: an upstream that
// trickles its body cannot stretch a background request past `ms`.
export function attachRequestTimeout(req: http.ClientRequest, ms: number, onTimeout: () => void): void {
  const timer = setTimeout(onTimeout, ms);
  timer.unref();
  req.once('close', () => clearTimeout(timer));
}

// Background reads of upstream JSON (swagger snapshot, cache refresh,
// /version probe). Never used on the path of a client request.
@Injectable()
export class UpstreamClient {
  constructor(@Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig) {}

  getBackendJson(urlPath: string): Promise<UpstreamJson> {
    return this.getUpstreamJson(this.config.backendUrl, urlPath);
  }

  // isNewConnection: the request takes a connection of its own and never one
  // that was kept from an earlier request.
  getUpstreamJson(baseUrl: string, urlPath: string, isNewConnection = false): Promise<UpstreamJson> {
    return new Promise((resolve, reject) => {
      const target = new URL(baseUrl);
      const req = http.request(
        {
          hostname: target.hostname,
          port: backendPortFor(target),
          path: urlPath,
          method: 'GET',
          ...(isNewConnection ? { agent: false } : {}),
        },
        (resp) => {
          const chunks: Buffer[] = [];
          resp.on('error', reject);
          resp.on('data', (c: Buffer) => chunks.push(c));
          resp.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (raw === '') {
              resolve({ status: resp.statusCode, json: null, empty: true });
              return;
            }
            try {
              resolve({ status: resp.statusCode, json: JSON.parse(raw), empty: false });
            } catch (err) {
              reject(err);
            }
          });
        },
      );
      req.on('error', reject);
      attachRequestTimeout(req, this.config.requestTimeoutMs, () => {
        req.destroy();
        reject(new Error('timeout'));
      });
      req.end();
    });
  }
}
