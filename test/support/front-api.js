'use strict';

// Test seam over the compiled application in dist/ (npm run build). It
// creates the Nest application the way src/main.ts does, without listening,
// and returns the helpers the pins use under the names they had before the
// NestJS port, each bound to the service that holds it now.

const path = require('path');

const repoRoot = path.join(__dirname, '..', '..');
const distDir = path.join(repoRoot, 'dist');
const mainJs = path.join(distDir, 'main.js');

function dist(rel) {
  return require(path.join(distDir, rel));
}

const config = dist('config/config.js');
const responseTime = dist('config/response-time.js');
const features = dist('feature/features.js');
const response = dist('http/response.js');
const requestTarget = dist('http/request-target.js');
const allowlist = dist('listed-route/allowlist.js');
const dataSourceModule = dist('db-read/data-source.js');
const upstreamClient = dist('upstream/upstream-client.js');
const versionPage = dist('version/version-page.js');
const wallet = dist('wallet/wallet-forward.service.js');
const { createFrontApi } = dist('app.js');
const { FeatureService } = dist('feature/feature.service.js');
const { FrontServerService } = dist('front-server/front-server.service.js');
const { DeadlineService } = dist('deadline/deadline.service.js');
const { BackendForwardService } = dist('forward/backend-forward.service.js');
const { SwaggerAllowlistService } = dist('listed-route/swagger-allowlist.service.js');
const { ListedRouteCacheService } = dist('listed-route/listed-route-cache.service.js');
const { CacheRefreshService } = dist('listed-route/cache-refresh.service.js');
const { UpstreamStatusService } = dist('version/upstream-status.service.js');
const { DbReadService } = dist('db-read/db-read.service.js');
const { ListedRouteController } = dist('listed-route/listed-route.controller.js');
const { VersionController } = dist('version/version.controller.js');
const bootTokens = dist('config/boot.module.js');

// Creates the application from process.env as it is now.
// `options.dataSource` stands in for the database connection src/main.ts
// creates when SQL_HOST is set.
async function loadFrontApi(options) {
  const opts = options ?? {};
  const featureSelection = opts.featureSelection ?? features.selectFeatureConfig(process.env.FEATURE_ENV);
  const app = await createFrontApi({ featureSelection, dataSource: opts.dataSource ?? null });
  const bootConfig = app.get(bootTokens.FRONT_API_CONFIG);
  const frontServer = app.get(FrontServerService);
  const deadline = app.get(DeadlineService);
  const forward = app.get(BackendForwardService);
  const walletForward = app.get(wallet.WalletForwardService);
  const swagger = app.get(SwaggerAllowlistService);
  const listedCache = app.get(ListedRouteCacheService);
  const refresh = app.get(CacheRefreshService);
  const upstreamStatus = app.get(UpstreamStatusService);
  const db = app.get(DbReadService);
  const featureService = app.get(FeatureService);
  return {
    app,
    config: bootConfig,
    listedRouteController: app.get(ListedRouteController),
    versionController: app.get(VersionController),
    orFallback: config.orFallback,
    backendPortFor: config.backendPortFor,
    commitFrom: config.commitFrom,
    COMMIT: bootConfig.commit,
    CACHE_MAX: bootConfig.cacheMax,
    CACHE_PREFIXES: allowlist.CACHE_PREFIXES,
    EXACT_GET_PATHS: allowlist.EXACT_GET_PATHS,
    DERIVED_GET_PATHS: allowlist.DERIVED_GET_PATHS,
    PREFLIGHT_PREFIXES: allowlist.PREFLIGHT_PREFIXES,
    QUERY_GET_TARGETS: allowlist.QUERY_GET_TARGETS,
    cache: listedCache.cache,
    isServedPath: allowlist.isServedPath,
    isLocallyFilledPath: swagger.isLocallyFilledPath.bind(swagger),
    isKnownLocalRequest: swagger.isKnownLocalRequest.bind(swagger),
    isCacheable: listedCache.isCacheable.bind(listedCache),
    cacheKey: listedCache.cacheKey.bind(listedCache),
    refreshSwagger: swagger.refreshSwagger.bind(swagger),
    refreshCache: refresh.refreshCache.bind(refresh),
    cacheRefreshPaths: refresh.cacheRefreshPaths.bind(refresh),
    rejectUnserved: response.rejectUnserved,
    isSafePath: requestTarget.isSafePath,
    decodeUnreservedEscapes: requestTarget.decodeUnreservedEscapes,
    hasUnreservedEscape: requestTarget.hasUnreservedEscape,
    canonicalRequestTarget: requestTarget.canonicalRequestTarget,
    applyCanonicalTarget: requestTarget.applyCanonicalTarget,
    rejectInvalidPath: requestTarget.rejectInvalidPath,
    forwardHeaders: requestTarget.forwardHeaders,
    proxy: forward.proxy.bind(forward),
    isWalletPath: wallet.isWalletPath,
    proxyWallet: walletForward.proxyWallet.bind(walletForward),
    dbRead: db,
    putCache: listedCache.putCache.bind(listedCache),
    getCached: listedCache.getCached.bind(listedCache),
    highlightJson: versionPage.highlightJson,
    localVersion: upstreamStatus.localVersion.bind(upstreamStatus),
    upstreamStatus: upstreamStatus.upstreamStatus.bind(upstreamStatus),
    upstreamSeen: upstreamStatus.seen,
    UPSTREAM_CHECKS: upstreamStatus.checks,
    UPSTREAM_STALE_MS: bootConfig.upstreamStaleMs,
    checkUpstream: upstreamStatus.checkUpstream.bind(upstreamStatus),
    checkUpstreams: upstreamStatus.checkUpstreams.bind(upstreamStatus),
    getUpstreamJson: app.get(upstreamClient.UpstreamClient).getUpstreamJson.bind(app.get(upstreamClient.UpstreamClient)),
    sendJson: response.sendJson,
    sendVersion: versionPage.sendVersion,
    attachRequestTimeout: upstreamClient.attachRequestTimeout,
    attachResponseBudget: deadline.attachResponseBudget.bind(deadline),
    openDataSource: dataSourceModule.openDataSource,
    logPoolError: dataSourceModule.logPoolError,
    canWrite: response.canWrite,
    onUpstreamBreak: response.onUpstreamBreak,
    logDeadlineError: deadline.logDeadlineError.bind(deadline),
    DEFAULT_MAX_RESPONSE_MS: responseTime.DEFAULT_MAX_RESPONSE_MS,
    ENDPOINT_MAX_RESPONSE_MS: responseTime.ENDPOINT_MAX_RESPONSE_MS,
    maxResponseMs: responseTime.maxResponseMs,
    outboundTimeoutMs: config.outboundTimeoutMs,
    setSwaggerSpec: (value) => {
      swagger.swaggerSpec = value;
    },
    getSwaggerSpec: () => swagger.swaggerSpec,
    getDataSource: () => db.dataSource,
    boot: frontServer.boot.bind(frontServer),
    maybeExitAfterBoot: frontServer.maybeExitAfterBoot.bind(frontServer),
    REQUEST_TIMEOUT_MS: bootConfig.requestTimeoutMs,
    FEATURE_ENV: featureService.featureEnv,
    isFeatureEnabled: featureService.isFeatureEnabled,
    server: frontServer.server,
  };
}

// Runs `fn` with process.env changed by `vars` (undefined deletes a key) and
// restores the previous values afterwards.
async function withEnv(vars, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

module.exports = {
  repoRoot,
  distDir,
  mainJs,
  dist,
  loadFrontApi,
  withEnv,
};
