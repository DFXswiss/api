// Versioned feature configuration (the DFX feature configuration model).
// One file per environment in config/features/ holds only non-secret boolean
// switches. Connection settings and secrets stay environment variables.

import * as fs from 'fs';
import * as path from 'path';

export type FeatureConfig = Record<string, boolean>;

export interface FeatureSelection {
  env: string | null;
  config: FeatureConfig;
}

// Every feature switch of this process. A new switch adds its name here and
// one boolean entry to every file in config/features/. The values in dev.json,
// stg.json and prd.json follow the A38 method
// (https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches);
// test.json switches every feature on by definition. test/features.test.js
// fails on any difference between stg.json and prd.json.
//
// dbMasterData: GET/HEAD /v1/country and /v1/language may be answered from
// the database (src/db-read/); FRONT_API_DB_ROUTES names which of them are.
//
// walletLoginMetrics: POST /v1/telemetry/wallet-login answered here: one
// privacy-safe outcome record per browser wallet login attempt of the app,
// logged for the aggregate monitoring (src/wallet-login-metrics/); off means
// not listed.
export const FEATURES: string[] = ['dbMasterData', 'walletLoginMetrics'];

// `test` is the switch set of test harnesses (E2E stacks): every feature on.
// It is never deployed and is not compared with another file.
export const FEATURE_ENVIRONMENTS = ['loc', 'dev', 'stg', 'prd', 'test'];
// Compiled to dist/feature/, so the repository root is two levels up.
export const FEATURE_CONFIG_DIR = path.join(__dirname, '..', '..', 'config', 'features');

export function featureFilePath(env: string, dir?: string): string {
  return path.join(dir ?? FEATURE_CONFIG_DIR, env + '.json');
}

// Throws unless `config` has exactly the keys of `features` and only booleans.
export function checkFeatureConfig(config: unknown, features: string[], label: string): FeatureConfig {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('feature config ' + label + ': not an object');
  }
  const values = config as Record<string, unknown>;
  for (const name of features) {
    if (!Object.prototype.hasOwnProperty.call(values, name)) {
      throw new Error('feature config ' + label + ': missing key ' + name);
    }
    if (typeof values[name] !== 'boolean') {
      throw new Error('feature config ' + label + ': ' + name + ' is not a boolean');
    }
  }
  for (const name of Object.keys(values)) {
    if (!features.includes(name)) {
      throw new Error('feature config ' + label + ': extra key ' + name);
    }
  }
  return values as FeatureConfig;
}

export function readFeatureConfig(env: string, features: string[], dir?: string): FeatureConfig {
  const raw = fs.readFileSync(featureFilePath(env, dir), 'utf8');
  return checkFeatureConfig(JSON.parse(raw), features, env);
}

export function allFeaturesOff(features: string[]): FeatureConfig {
  return Object.fromEntries(features.map((name) => [name, false]));
}

// Selects the configuration once at boot from FEATURE_ENV. Unset (or empty)
// selects every feature off, so a deployment that does not set the variable
// keeps today's behaviour. A set value that is not a known environment throws:
// there is no permissive fallback.
export function selectFeatureConfig(rawEnv: string | undefined, features?: string[], dir?: string): FeatureSelection {
  const list = features ?? FEATURES;
  if (rawEnv === undefined || rawEnv === '') {
    return { env: null, config: allFeaturesOff(list) };
  }
  if (!FEATURE_ENVIRONMENTS.includes(rawEnv)) {
    throw new Error('FEATURE_ENV must be one of ' + FEATURE_ENVIRONMENTS.join(', ') + '; got ' + JSON.stringify(rawEnv));
  }
  return { env: rawEnv, config: readFeatureConfig(rawEnv, list, dir) };
}

// The one accessor. Code reads a switch only through the function this
// returns; an unknown feature name throws instead of reading as off.
export function createFeatureAccessor(config: FeatureConfig, features?: string[]): (name: string) => boolean {
  const list = features ?? FEATURES;
  const frozen = Object.freeze({ ...config });
  return function isFeatureEnabled(name: string): boolean {
    if (!list.includes(name)) throw new Error('unknown feature ' + name);
    return frozen[name] === true;
  };
}
