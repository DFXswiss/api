import { CreateDateColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

// Base of every shared entity. It is no entity itself: a consumer declares
// its own @Entity() subclass, which inherits these columns.
export abstract class CoreEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @UpdateDateColumn()
  updated: Date;

  @CreateDateColumn()
  created: Date;
}
