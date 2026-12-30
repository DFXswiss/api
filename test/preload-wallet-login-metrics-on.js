'use strict';

// A test preload (`node -r ./test/preload-wallet-login-metrics-on.js`): the
// application starts with a fixture feature configuration in which
// walletLoginMetrics is on and every other feature off, whatever any file in
// config/features/ holds. No test depends on the position of a real
// environment file. It replaces the selection of the compiled
// dist/feature/features.js, which src/main.ts and test/support/front-api.js
// both call through the module's exports at boot (npm run build first).

const features = require('./support/front-api').dist('feature/features.js');

features.selectFeatureConfig = () => ({
  env: 'fixture',
  config: { ...features.allFeaturesOff(features.FEATURES), walletLoginMetrics: true },
});
