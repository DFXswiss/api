import { CountryBase, LanguageBase } from '@dfx.swiss/api-core';
import { Entity } from 'typeorm';

// Read-only entities of the shared master-data tables, declared on the base
// classes of @dfx.swiss/api-core. The schema belongs to the upstream backend: this
// process never synchronizes, migrates or writes it.

@Entity('country')
export class CountryEntity extends CountryBase {}

@Entity('language')
export class LanguageEntity extends LanguageBase {}
