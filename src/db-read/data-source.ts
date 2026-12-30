import { DataSource } from 'typeorm';
import { DEFAULT_MAX_RESPONSE_MS } from '../config/response-time';
import { CountryEntity, LanguageEntity } from './entities';

// Every database wait of this process ends within the default maximum response
// time, although no request ever waits on the database: it caps acquiring a
// connection and each statement. All statements run in the background, so none
// stands behind an endpoint with a higher maximum.
export const DB_CONNECTION_TIMEOUT_MS = DEFAULT_MAX_RESPONSE_MS;
export const DB_STATEMENT_TIMEOUT_MS = DEFAULT_MAX_RESPONSE_MS;

export function logPoolError(err: Error): void {
  console.error('db pool', err.message);
}

// The optional read-only Postgres connection of the database routes, created
// at boot when SQL_HOST is set. An incomplete SQL_* set stops the boot.
// Creating it opens no connection: it connects in the background
// (DbReadService) and only while a database route is switched on, so the boot
// never waits on the database and never fails because it is down.
export function openDataSource(): DataSource | null {
  if (!process.env.SQL_HOST) return null;
  if (!process.env.SQL_PORT || !process.env.SQL_DB || !process.env.SQL_USERNAME || process.env.SQL_PASSWORD === undefined) {
    console.error('SQL_HOST set but SQL_PORT/SQL_DB/SQL_USERNAME/SQL_PASSWORD missing');
    process.exit(1);
  }
  const sslOn = String(process.env.SQL_SSL ?? '') === 'true';
  return new DataSource({
    type: 'postgres',
    host: process.env.SQL_HOST,
    port: +process.env.SQL_PORT,
    username: process.env.SQL_USERNAME,
    password: process.env.SQL_PASSWORD,
    database: process.env.SQL_DB,
    ssl: sslOn ? { rejectUnauthorized: false } : false,
    entities: [CountryEntity, LanguageEntity],
    synchronize: false,
    migrationsRun: false,
    migrations: [],
    logging: false,
    poolErrorHandler: logPoolError,
    extra: {
      max: 4,
      connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: 30000,
      statement_timeout: DB_STATEMENT_TIMEOUT_MS,
    },
  });
}
