'use strict';

/*
 * Every route this process answers or forwards, by the name a record gives it (a HEAD request has no row of its own):
 *
 * - the paths of src/listed-route/allowlist.ts it answers itself, and `GET <prefix>/*` for the nested paths below a
 *   listed prefix, which only the swagger snapshot names at run time;
 * - the listed targets with a query (QUERY_GET_TARGETS), each under its whole target, with its preflight;
 * - the preflight of these GETs on and below a PREFLIGHT_PREFIXES entry (`OPTIONS <path>`); every other OPTIONS of a
 *   listed path is forwarded;
 * - the wallet login records (POST and its preflight);
 * - what it forwards, as two groups, because this process neither knows nor names a forwarded route:
 *   `ANY /v1/wallet/*` and `ANY /*`;
 * - `WAITED /*`: a request forwarded to the backend that waited for it, because a connection failed and the request was
 *   asked again (WAITED_BACKEND of src/request-time/request-time.ts). What the request did gives it this row, not its
 *   path; the row holds the maximum that covers the wait.
 */

const fs = require('node:fs');
const path = require('node:path');

function listOf(text, name) {
  const match = new RegExp(`export const ${name} = \\[([^\\]]*)\\];`).exec(text);
  if (!match) throw new Error(`src/listed-route/allowlist.ts has no list ${name}`);
  const content = match[1].replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '').trim();
  const entries = [...content.matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
  if (content && !entries.length) throw new Error(`cannot read an entry of ${name} in src/listed-route/allowlist.ts`);
  return entries;
}

// The files with a decorator of a route. Their routes are the ones listEndpoints names; a route anywhere else, or one
// more here, would be missing in the list.
const CONTROLLERS = {
  'listed-route/listed-route.controller.ts': ['@Controller()', '@Get()', "@Get('*')", "@Options('*')"],
  'version/version.controller.ts': ['@Controller()', "@Get('version')"],
  'wallet-login-metrics/wallet-login-metrics.controller.ts': ['@Post()', '@Options()'],
};
const DECORATOR = /^\s*(@(?:Controller|Get|Post|Put|Patch|Delete|All|Options|Head|Search|Sse)\([^)]*\))/gm;

function checkControllers(root) {
  const src = path.join(root, 'src');
  for (const entry of fs.readdirSync(src, { recursive: true })) {
    const file = entry.split(path.sep).join('/');
    if (!file.endsWith('.ts')) continue;
    const known = CONTROLLERS[file] ?? [];
    for (const [, decorator] of fs.readFileSync(path.join(src, file), 'utf8').matchAll(DECORATOR)) {
      // The path of the login records is read below.
      if (known.includes(decorator) || (file.startsWith('wallet-login-metrics/') && /^@Controller\('/.test(decorator))) continue;
      throw new Error(`src/${file}: ${decorator} is a route scripts/response-times/routes.js does not name`);
    }
  }
}

function listEndpoints(root) {
  checkControllers(root);
  const read = (file) => fs.readFileSync(path.join(root, 'src', file), 'utf8');
  const allowlist = read('listed-route/allowlist.ts');
  const prefixes = listOf(allowlist, 'CACHE_PREFIXES');
  const derived = listOf(allowlist, 'DERIVED_GET_PATHS');
  // A listed target with a query has a copy, a name and a preflight of its own.
  const targets = listOf(allowlist, 'QUERY_GET_TARGETS');
  const answered = [...listOf(allowlist, 'EXACT_GET_PATHS'), ...prefixes, ...prefixes.map((prefix) => `${prefix}/*`), ...derived, ...targets];
  // The paths whose GET has a preflight that is answered here (src/listed-route/preflight.ts).
  const asked = listOf(allowlist, 'PREFLIGHT_PREFIXES');
  const unlisted = asked.find((prefix) => !prefixes.includes(prefix));
  if (unlisted) throw new Error(`PREFLIGHT_PREFIXES names ${unlisted}, which is no entry of CACHE_PREFIXES`);
  const preflights = [
    ...asked,
    ...asked.map((prefix) => `${prefix}/*`),
    ...derived.filter((route) => asked.some((prefix) => route.startsWith(`${prefix}/`))),
    ...targets,
  ];

  const records = /@Controller\('([^']+)'\)/.exec(read('wallet-login-metrics/wallet-login-metrics.controller.ts'));
  if (!records) throw new Error('the wallet login records have no controller path');

  return [
    ...answered.map((route) => `GET ${route}`),
    ...preflights.map((route) => `OPTIONS ${route}`),
    `POST /${records[1]}`,
    `OPTIONS /${records[1]}`,
    'ANY /v1/wallet/*',
    'ANY /*',
    'WAITED /*',
  ];
}

module.exports = { listEndpoints };
