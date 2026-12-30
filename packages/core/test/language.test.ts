import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LanguageBase, LanguageDto, LanguageDtoMapper } from '../src';

class Language extends LanguageBase {}

function language(values: Partial<Language>): Language {
  return Object.assign(new Language(), values);
}

test('language dto keeps the key order of the API', () => {
  const entity = language({
    enable: true,
    foreignName: 'Deutsch',
    symbol: 'DE',
    name: 'German',
    id: 2,
    created: new Date(0),
    updated: new Date(0),
  });

  const dto = LanguageDtoMapper.entityToDto(entity);

  assert.ok(dto instanceof LanguageDto);
  assert.equal(JSON.stringify(dto), '{"id":2,"name":"German","symbol":"DE","foreignName":"Deutsch","enable":true}');
});

test('language dto list maps every entity in order', () => {
  const dtos = LanguageDtoMapper.entitiesToDto([
    language({ id: 1, name: 'English', symbol: 'EN', foreignName: 'English', enable: true }),
    language({ id: 3, name: 'French', symbol: 'FR', foreignName: 'Français', enable: false }),
  ]);

  assert.equal(
    JSON.stringify(dtos),
    '[{"id":1,"name":"English","symbol":"EN","foreignName":"English","enable":true},' +
      '{"id":3,"name":"French","symbol":"FR","foreignName":"Français","enable":false}]',
  );
  assert.deepEqual(LanguageDtoMapper.entitiesToDto([]), []);
});
