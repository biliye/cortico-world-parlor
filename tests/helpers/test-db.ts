import { type Db } from '../../src/gateway/db/db.ts';
import { closePgTestDb, openPgTestDb } from './pg.ts';

export const openTestDb = async (file = ':memory:'): Promise<Db> => openPgTestDb(file);

export const closeTestDb = closePgTestDb;
