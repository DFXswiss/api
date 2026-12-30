import { COUNTRY_DTO_COLUMNS, CountryDtoMapper, LanguageDtoMapper } from '@dfx.swiss/api-core';
import { DataSource, FindOptionsSelect } from 'typeorm';
import { CountryEntity, LanguageEntity } from './entities';

// The columns LanguageDtoMapper reads.
export const LANGUAGE_DTO_COLUMNS = ['id', 'name', 'symbol', 'foreignName', 'enable'];

export function selectColumns<T>(columns: readonly string[]): FindOptionsSelect<T> {
  return Object.fromEntries(columns.map((column) => [column, true])) as FindOptionsSelect<T>;
}

// One database route: reads its rows and maps them with the mapper of
// @dfx.swiss/api-core to the DTO list the upstream backend returns.
//
// The row order follows the upstream: it reads these tables with a repository find without an
// order, so Postgres returns them in the order of a sequential scan of the
// table. These reads issue the same unordered query on the same table, so both
// get the same order; an ORDER BY here would differ from the upstream as soon
// as an updated row has moved in the table. The shadow comparison
// (test/shadow/compare-master-data.js) checks the order.
export interface DbRoute {
  read(dataSource: DataSource): Promise<unknown[]>;
}

export const DB_ROUTES: Record<string, DbRoute> = {
  '/v1/country': {
    read: async (dataSource) =>
      CountryDtoMapper.entitiesToDto(
        await dataSource.getRepository(CountryEntity).find({ select: selectColumns<CountryEntity>(COUNTRY_DTO_COLUMNS) }),
      ),
  },
  '/v1/language': {
    read: async (dataSource) =>
      LanguageDtoMapper.entitiesToDto(
        await dataSource.getRepository(LanguageEntity).find({ select: selectColumns<LanguageEntity>(LANGUAGE_DTO_COLUMNS) }),
      ),
  },
};

export const DB_ROUTE_PATHS = Object.keys(DB_ROUTES);

export interface DbRouteSelection {
  routes: string[];
  ignored: string[];
  reason: string;
}

// The listed paths answered from the database. FRONT_API_DB_ROUTES is a comma
// list of paths; only DB_ROUTE_PATHS count, every other entry is ignored (and
// logged at boot). The feature dbMasterData is the upper bound: while it is
// off, or while no database is configured (SQL_HOST unset), no path is
// answered from the database whatever the list says. The list can therefore
// only narrow what the feature allows.
export function selectDbRoutes(featureOn: boolean, hasDataSource: boolean, raw: string | undefined): DbRouteSelection {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  const listed = [...new Set(entries.filter((entry) => DB_ROUTE_PATHS.includes(entry)))];
  const ignored = entries.filter((entry) => !DB_ROUTE_PATHS.includes(entry));
  if (!featureOn) return { routes: [], ignored, reason: 'feature dbMasterData off' };
  if (!hasDataSource) return { routes: [], ignored, reason: 'SQL_HOST unset' };
  if (listed.length === 0) return { routes: [], ignored, reason: 'FRONT_API_DB_ROUTES names none' };
  return { routes: listed, ignored, reason: 'FRONT_API_DB_ROUTES' };
}
