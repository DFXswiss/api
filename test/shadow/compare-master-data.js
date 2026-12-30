#!/usr/bin/env node
'use strict';

// Shadow comparison of the master-data routes: asks this process (--front)
// and the upstream HTTP backend (--upstream) the same requests and reports
// every difference. Tooling, not production code (CONTRIBUTING.md, Build &
// Test: test/** is outside the coverage gate and the image).
//
//   node test/shadow/compare-master-data.js --front http://127.0.0.1:3000 --upstream http://127.0.0.1:3001
//
// Paths: the prefixes /v1/asset, /v1/fiat, /v1/country and /v1/language and
// every nested path this process answers under them today, read from the
// upstream's /swagger-json with the same rule as src/listed-route/ (a `get`
// operation, under the prefix, no `{` template).
//
// GET: the status, the media type of content-type, and the JSON body (deep
// equal including the order of keys and of array items). A JSON content-type
// without charset counts as charset=utf-8 (JSON is UTF-8 by definition).
// HEAD: the status, the media type of content-type and content-length.
//
// Prints one line per request and every difference, and exits 1 on any
// difference, 2 on a usage or network error.

const http = require('http');
const https = require('https');

const PREFIXES = ['/v1/asset', '/v1/fiat', '/v1/country', '/v1/language'];

function usage(message) {
  if (message) console.error(message);
  console.error('usage: compare-master-data.js --front <base URL> --upstream <base URL> [--timeout-ms 10000]');
  process.exit(2);
}

function parseArgs(argv) {
  const args = { timeoutMs: 10000 };
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (value === undefined) usage('missing value for ' + argv[i]);
    if (argv[i] === '--front') args.front = value;
    else if (argv[i] === '--upstream') args.upstream = value;
    else if (argv[i] === '--timeout-ms') args.timeoutMs = +value;
    else usage('unknown argument ' + argv[i]);
  }
  if (!args.front || !args.upstream) usage('--front and --upstream are required');
  return args;
}

function fetchRaw(base, path, method, timeoutMs) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, base);
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, { method, headers: { accept: 'application/json' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout after ' + timeoutMs + ' ms')));
    req.on('error', reject);
    req.end();
  });
}

function isServedPath(path) {
  return PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix + '/'));
}

// The nested GET paths this process answers itself (isLocallyFilledPath).
function nestedPaths(swagger) {
  const paths = (swagger && swagger.paths) || {};
  return Object.keys(paths)
    .filter((p) => isServedPath(p) && !PREFIXES.includes(p) && !p.includes('{') && paths[p] && paths[p].get !== undefined)
    .sort();
}

function mediaType(value) {
  const raw = String(value ?? '').toLowerCase();
  const [type, ...params] = raw.split(';').map((part) => part.trim());
  let charset = params.find((p) => p.startsWith('charset='));
  charset = charset ? charset.slice('charset='.length) : '';
  if (type === 'application/json' && charset === '') charset = 'utf-8';
  return charset ? type + '; charset=' + charset : type;
}

// Every difference between two JSON values, with the order of object keys.
function jsonDiff(a, b, at, out) {
  if (out.length >= 20) return out;
  const typeA = Array.isArray(a) ? 'array' : a === null ? 'null' : typeof a;
  const typeB = Array.isArray(b) ? 'array' : b === null ? 'null' : typeof b;
  if (typeA !== typeB) {
    out.push(at + ': ' + typeA + ' ' + JSON.stringify(a) + ' vs ' + typeB + ' ' + JSON.stringify(b));
    return out;
  }
  if (typeA === 'array') {
    if (a.length !== b.length) out.push(at + ': length ' + a.length + ' vs ' + b.length);
    for (let i = 0; i < Math.min(a.length, b.length); i++) jsonDiff(a[i], b[i], at + '[' + i + ']', out);
    return out;
  }
  if (typeA === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    const missing = keysB.filter((k) => !keysA.includes(k));
    const extra = keysA.filter((k) => !keysB.includes(k));
    if (missing.length > 0) out.push(at + ': front lacks ' + missing.join(','));
    if (extra.length > 0) out.push(at + ': front adds ' + extra.join(','));
    if (missing.length === 0 && extra.length === 0 && keysA.join(',') !== keysB.join(',')) {
      out.push(at + ': key order ' + keysA.join(',') + ' vs ' + keysB.join(','));
    }
    for (const k of keysA) if (keysB.includes(k)) jsonDiff(a[k], b[k], at + '.' + k, out);
    return out;
  }
  if (a !== b) out.push(at + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b));
  return out;
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function compareGet(front, upstream) {
  const diffs = [];
  if (front.status !== upstream.status) diffs.push('status ' + front.status + ' vs ' + upstream.status);
  const typeFront = mediaType(front.headers['content-type']);
  const typeUpstream = mediaType(upstream.headers['content-type']);
  if (typeFront !== typeUpstream) diffs.push('content-type ' + typeFront + ' vs ' + typeUpstream);
  if (front.body === '' && upstream.body === '') return diffs;
  const jf = parseJson(front.body);
  const ju = parseJson(upstream.body);
  if (!jf.ok || !ju.ok) {
    if (front.body !== upstream.body) diffs.push('body (not JSON) differs');
    return diffs;
  }
  for (const d of jsonDiff(jf.value, ju.value, 'body', [])) diffs.push(d);
  return diffs;
}

function compareHead(front, upstream) {
  const diffs = [];
  if (front.status !== upstream.status) diffs.push('status ' + front.status + ' vs ' + upstream.status);
  const typeFront = mediaType(front.headers['content-type']);
  const typeUpstream = mediaType(upstream.headers['content-type']);
  if (typeFront !== typeUpstream) diffs.push('content-type ' + typeFront + ' vs ' + typeUpstream);
  if (front.headers['content-length'] !== upstream.headers['content-length']) {
    diffs.push('content-length ' + front.headers['content-length'] + ' vs ' + upstream.headers['content-length']);
  }
  if (front.body !== '' || upstream.body !== '') diffs.push('HEAD with a body');
  return diffs;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const swagger = await fetchRaw(args.upstream, '/swagger-json', 'GET', args.timeoutMs);
  const spec = swagger.status === 200 ? parseJson(swagger.body) : { ok: false };
  const nested = spec.ok ? nestedPaths(spec.value) : [];
  console.log('upstream swagger: ' + (spec.ok ? 'loaded' : 'not loaded (status ' + swagger.status + ')') + ', nested paths: ' + (nested.join(' ') || 'none'));
  const paths = [...PREFIXES, ...nested];

  let differences = 0;
  for (const path of paths) {
    for (const method of ['GET', 'HEAD']) {
      const [front, upstream] = await Promise.all([
        fetchRaw(args.front, path, method, args.timeoutMs),
        fetchRaw(args.upstream, path, method, args.timeoutMs),
      ]);
      const diffs = method === 'GET' ? compareGet(front, upstream) : compareHead(front, upstream);
      const via = front.headers['x-front-api'] ?? '-';
      const size = method === 'GET' ? ' ' + Buffer.byteLength(front.body) + ' bytes' : '';
      const items = method === 'GET' ? parseJson(front.body) : { ok: false };
      const count = items.ok && Array.isArray(items.value) ? ' ' + items.value.length + ' items' : '';
      console.log((diffs.length === 0 ? 'equal  ' : 'DIFFERS') + ' ' + method.padEnd(4) + ' ' + path + ' status ' + front.status + ' via ' + via + size + count);
      for (const d of diffs) console.log('        ' + d);
      differences += diffs.length;
    }
  }
  console.log(differences === 0 ? 'no differences in ' + paths.length * 2 + ' requests' : differences + ' differences');
  process.exit(differences === 0 ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('error:', err.message);
    process.exit(2);
  });
}

module.exports = { jsonDiff, mediaType, nestedPaths, compareGet, compareHead };
