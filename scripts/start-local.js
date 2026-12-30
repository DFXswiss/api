'use strict';

const DEFAULT_FRONT_PORT = '3000';
const DEFAULT_FRONT_BIND = '127.0.0.1';
const DEFAULT_BACKEND_PORT = 3004;

function orFallback(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return value;
}

function shouldStartLocalBackend(env) {
  return env.BACKEND_URL === undefined || env.BACKEND_URL === null || env.BACKEND_URL === '';
}

function applyLocalDefaults(env) {
  env.BIND = orFallback(env.BIND, DEFAULT_FRONT_BIND);
  env.PORT = orFallback(env.PORT, DEFAULT_FRONT_PORT);
  return env;
}

if (require.main === module) {
  applyLocalDefaults(process.env);

  let localBackend;

  function startFrontApi() {
    // Load production code (built into dist/ by `npm run build`, which
    // `npm start` runs first) only after BACKEND_URL is available. The
    // bootstrap runs the same boot checks and order as `node dist/main.js`.
    const { bootstrap } = require('../dist/main.js');
    const { FrontServerService } = require('../dist/front-server/front-server.service.js');
    let app;

    function closeLocalBackend() {
      if (localBackend === undefined) {
        process.exit(0);
        return;
      }
      localBackend.close(() => process.exit(0));
    }

    function shutdown() {
      if (app === undefined) {
        closeLocalBackend();
        return;
      }
      app.get(FrontServerService).server.close(closeLocalBackend);
    }

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    bootstrap().then((started) => {
      app = started;
    });
  }

  if (!shouldStartLocalBackend(process.env)) {
    startFrontApi();
  } else {
    const { createLocalBackend } = require('./local-backend.js');
    const configuredPort = orFallback(process.env.LOCAL_BACKEND_PORT, DEFAULT_BACKEND_PORT);
    const port = Number(configuredPort);
    localBackend = createLocalBackend();

    localBackend.on('error', (error) => {
      console.error(error);
      process.exit(1);
    });
    localBackend.listen(port, '127.0.0.1', () => {
      const boundPort = localBackend.address().port;
      process.env.BACKEND_URL = `http://127.0.0.1:${boundPort}`;
      console.log(`local backend http://127.0.0.1:${boundPort}`);
      startFrontApi();
    });
  }
}

module.exports = {
  DEFAULT_FRONT_PORT,
  DEFAULT_FRONT_BIND,
  DEFAULT_BACKEND_PORT,
  shouldStartLocalBackend,
  applyLocalDefaults,
};
