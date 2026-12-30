import { LanguageBase } from '../entity/language.base';

export class LanguageDto {
  id: number;
  name: string;
  symbol: string;
  foreignName: string;
  enable: boolean;
}

export class LanguageDtoMapper {
  static entityToDto(language: LanguageBase): LanguageDto {
    const dto: LanguageDto = {
      id: language.id,
      name: language.name,
      symbol: language.symbol,
      foreignName: language.foreignName,
      enable: language.enable,
    };

    return Object.assign(new LanguageDto(), dto);
  }

  static entitiesToDto(languages: LanguageBase[]): LanguageDto[] {
    return languages.map((language) => LanguageDtoMapper.entityToDto(language));
  }
}
