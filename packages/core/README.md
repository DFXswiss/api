# @dfx.swiss/api-core

Shared core of the DFX API: TypeORM entity base classes with the public columns
of the shared tables, the DTOs of their public routes, and the mappers that
build those DTOs. The mappers reproduce the JSON of the upstream backend's
mappers, byte for byte (same keys, same key order, same nulls, same rounding of
the limits), so the front API and the upstream backend can build the same DTOs
from this package.

A mapper is not a whole route. The upstream fiat route applies, after its
mapper, a display mask per currency: for a currency that is hidden (USD by
default) it sets `buyable`, `sellable`, `cardBuyable`, `cardSellable`,
`instantBuyable` and `instantSellable` to `false` and keeps the limits.
`FiatDtoMapper` does not apply that mask (a unit test pins this). A consumer
that serves `/v1/fiat` must apply it itself; moving it into this package is part
of the later fiat step.

Contents:

- Entity base classes: `CoreEntity` (`id`, `updated`, `created`),
  `LanguageBase`, `CountryBase`, `FiatBase`, `AssetBase`, with the enums their
  columns use (`Blockchain`, `AssetType`, `AssetCategory`, `RealUnitResidence`,
  `RealUnitNationality`, `TaxTinRequirement`). `CountryBase` holds the TIN
  settings of the tax self-certification (`taxTinIndividual`, `taxTinEntity`,
  `taxTinFormat`, `taxTinFormatDescription`), which `CountryDto` carries as
  `tinIndividual`, `tinEntity`, `tinFormat` and `tinFormatDescription`; the
  CHECK constraints on the two requirement columns stay with the backend, which
  owns its migrations. It also holds `carfEnable` and `carfReciprocal`, which
  `CountryDto` carries under the same names: a country with both true receives
  data under the automatic exchange of information on crypto-assets.
- DTOs and mappers: `LanguageDto`/`LanguageDtoMapper`,
  `CountryDto`/`CountryDtoMapper` (with `COUNTRY_DTO_COLUMNS`),
  `FiatDto`/`FiatDetailDto`/`FiatDtoMapper`,
  `AssetDto`/`AssetDetailDto`/`AssetDtoMapper`, `FeeTier`,
  `FiatPaymentMethod`.
- `roundReadable(amount, AmountType)`, the rounding of the limits.

## Use

The base classes are no entities. A consumer declares its own entity, which
inherits the columns, and keeps its private columns, relations and logic in
that subclass:

```ts
import 'reflect-metadata';
import { Entity } from 'typeorm';
import { LanguageBase, LanguageDtoMapper } from '@dfx.swiss/api-core';

@Entity('language')
export class Language extends LanguageBase {}

const json = JSON.stringify(LanguageDtoMapper.entitiesToDto(languages));
```

Load `reflect-metadata` before this package (NestJS applications do): columns
without an explicit type take their type from the TypeScript property type.
`typeorm` 0.3.27 is a peer dependency; the only runtime dependency is
`bignumber.js` 9 (the rounding). The package reads no environment.

Values the package cannot know come from the consumer as a context argument:

- `FiatDtoMapper.toDetailDto(fiat, { minVolume, maxVolume, allowedIbanCountries })`:
  the volume limits in CHF and the accepted IBAN countries (empty when the fiat
  is not buyable).
- `AssetDtoMapper.toDto(asset, { explorerUrl, available, sellOpen })` and
  `toDetailDto(asset, { ..., minVolume, maxVolume })`: the explorer link, whether
  the product switch of the asset's blockchain is on, whether the blockchain is
  open for selling in the environment, and the volume limits in CHF.

### Blockchain values outside the enum

`Blockchain` equals the backend's enum and gets no other values. It is not a
database constraint: the `blockchain` column is a plain `varchar(256)`, and
stored rows may hold a value the enum lacks. The entity reads such a value as
it is, and `AssetDtoMapper` passes it through unchanged, as the backend does
(a unit test pins this).

The DTO classes carry no Swagger or validation decorators, so the package stays
free of any web framework. A consumer that documents its API keeps its own
decorated classes with the same fields.

## What never goes into this package

This package is public. It holds only what any client of the public API may
see. Never add:

- AML, risk or sanction rules, screening, or any compliance decision;
- bank matching, payout, liquidity or trading logic;
- integrations with third-party services, and their clients or settings;
- secrets, credentials, environment reads (`process.env`), host names,
  network addresses or other names of the infrastructure;
- private columns, relations or logic of the backend: they stay in the
  consumer's subclass.

`npm run check:architecture` enforces the mechanical part. It is a static
guard over reviewed code against accidental or hidden module, global and
environment access. It is no sandbox for hostile code: a determined author can
find paths that no static check sees, and code review and the review rules of
this repository keep such code out; the check catches what a review may
overlook.

The check parses every file of `src` and every `*.js` file of the built `dist`
with the TypeScript parser and judges the syntax tree: names and string values
are compared by their decoded text, and an identifier written with a `\u`
escape is itself a violation. Spacing, comments and escapes cannot hide a name
written as an identifier or as a single string literal. A name assembled from
parts (`+`, `join`, template parts) is not seen by the rules that compare
string values, so the internal-name and forbidden-word rules miss it; code
review covers that. A regular-expression literal is read only as raw text, so
an escaped name in it is not decoded and gets through those two rules as well.
A computed module name and a computed property key are refused, and the global
object and `process` cannot be named directly. An assembled name passed as an
argument to a runtime function (for example `__lookupGetter__` or
`Object.defineProperty`) is not seen and can reach them; the check is a static
guard, not a sandbox, and code review covers that. A file fails when it

- imports anything except `typeorm`, `bignumber.js` and relative paths that
  stay inside the scanned directory (`src` for a file of `src`, `dist` for a
  file of `dist`), through `import`, `export ... from`,
  `import x = require(...)`, `import(...)`, `require(...)` or a
  `/// <reference>`; a module name that is no fixed string (also a template
  literal with `${`) and a symbolic link count as well; in `dist`, `require`
  may appear only as such a call;
- names `require`, `module`, `eval`, `Function`, `globalThis`, `global`,
  `Reflect`, `Proxy`, `constructor`, `__proto__`, `arguments`, `caller`,
  `callee`, `getPrototypeOf`, `setPrototypeOf`, `getOwnPropertyDescriptor(s)`,
  `prepareStackTrace` or `captureStackTrace`, or `process`, `__dirname` or
  `__filename`, as an identifier, a property name or a string value (they load
  modules, run text as code, reach the global object or read the environment);
- reads a property with a computed key: only string and number literals may
  stand in `a[...]` and in a computed destructuring key; a computed member name
  of an object literal or a class may also be a dotted name such as an enum
  member;
- uses `with`, `import.meta` or `new.target`.

In `dist`, the helper functions tsc emits (`__decorate`, `__metadata`,
`__exportStar`, ...) pass only when they equal, character for character, the
helpers the installed TypeScript emits for `tsconfig.build.json`.

A file of `src` further must not match a pattern of internal names
(`architecture/denylist.json`: private network addresses, internal domains,
environment host names, credential assignments) and must not name the
forbidden areas (`aml`, `sanction`, `scorechain`, `ikna`, `liquidity`,
`payout`, `risk`, matched at the start of any identifier part, in any letter
case); both rules read the text and the decoded value of each escaped string.
The denylist holds only generic patterns, no real names. Its `allowedWords`
lift one word for one named file with a reason; the only entry is `sanction` in
`src/entity/realunit.enum.ts`, because `RealUnitResidence.SANCTION`
(`'Sanction'`) is a stored value the public country route returns, and that
file holds enum members only (`test/core-suite.sh` checks both). A review
decides the rest.

## Versioning

The package follows semantic versioning. A change of a shared table or of a
public DTO starts here: first a new core version (raise `version` in
`package.json` in the same pull request), then the consumers move to it. A
column definition here must equal the database schema the backend runs
(name, type, length, nullable, default, unique); the backend owns its
migrations. A removed or renamed column or DTO field is a major version.

Every push to `main` runs `.github/workflows/core-publish.yaml` (no paths
filter, by the CI start rule of CONTRIBUTING.md). Its `build` job, without an OIDC
token, installs, builds, tests and checks the package and uploads the packed
tarball. Its `publish` job, in the environment `npm-publish` and on `main`
only, gets the OIDC token, runs none of the package's code or dependencies,
checks that the npm of its pinned Node.js 24.24.0 is 11.5.1 or newer (npm
Trusted Publishing needs it; the job installs no other npm), and publishes exactly that tarball with provenance, unless that version is
published already. The workflow can also be started by hand
(`workflow_dispatch`); the publish job refuses every branch except `main`.

## One-time setup

An owner of the npm organization `dfx.swiss` does this once on npmjs:

1. Create the package `@dfx.swiss/api-core` (public): npmjs sets a trusted
   publisher only on a package that exists, so the owner publishes the first
   version by hand from a clean checkout (of the reviewed head or of `main`,
   see below) with `npm ci && npm run build && npm publish --access public`
   in `packages/core`. The workflow then skips that version and publishes
   every later one.
2. In the package settings on npmjs add a trusted publisher of type GitHub
   Actions with:
   - Organization or user: `DFXswiss`
   - Repository: `front-api` (GitHub repository `DFXswiss/front-api`)
   - Workflow filename: `core-publish.yaml`
   - Environment name: `npm-publish`
3. Optional: in the package settings require two-factor authentication and
   disallow tokens, so only the trusted publisher can publish.

The merge into `main` that brings this package starts `core publish` at once.
Its publish job fails while `@dfx.swiss/api-core` does not exist on npmjs or
has no trusted publisher. Two ways handle that:

- Recommended: before the merge, the owner publishes `0.1.0` by hand from the
  reviewed head of the pull request (the same commands in `packages/core` of a
  clean checkout of that commit) and registers the trusted publisher (step 2).
  The run after the merge then skips `0.1.0` and succeeds.
- Otherwise the first run after the merge fails. The owner publishes `0.1.0`
  by hand from `main` and registers the trusted publisher, then re-runs that
  run or starts the workflow by hand on `main`; it skips `0.1.0` and
  publishes every later version.

A repository admin creates the GitHub environment `npm-publish` (Settings →
Environments) with the deployment branch `main` only. The workflow needs no
stored credential; its publish job signs in to npmjs with the job's OIDC
token (`id-token: write`).

## Development

Node.js 24 (the publish workflow pins 24.24.0).

```bash
npm ci
npm run build                # dist/ with declarations
npm test                     # unit tests, 100% coverage of src
npm run check:architecture   # the rules above (after the build: it reads dist)
```

`bash test/core-suite.sh` in the repository root runs all of them and the pins
of the publish workflow.
