import { Column } from 'typeorm';
import { CoreEntity } from './core.entity';

// Public columns of a language. Consumers declare @Entity('language').
export abstract class LanguageBase extends CoreEntity {
  @Column({ unique: true, length: 10 })
  symbol: string;

  @Column({ length: 256 })
  name: string;

  @Column({ length: 256 })
  foreignName: string;

  @Column({ default: true })
  enable: boolean;
}
