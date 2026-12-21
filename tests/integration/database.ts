import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import type { DatabaseConfig } from '../../src/config.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set to run the integration tests (see README.md)`);
  return value;
}

export interface TestDatabase {
  config: DatabaseConfig;
  drop: () => Promise<void>;
}

/** Creates an empty, uniquely named database on the test server. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const server = {
    host: required('TEST_DB_HOST'),
    port: Number(required('TEST_DB_PORT')),
    user: required('TEST_DB_USER'),
    password: required('TEST_DB_PASSWORD'),
  };
  const name = `party_test_${randomBytes(6).toString('hex')}`;
  const admin = await mysql.createConnection({ ...server, allowPublicKeyRetrieval: true });
  await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci', [name]);
  return {
    config: { ...server, name },
    drop: async () => {
      await admin.query('DROP DATABASE ??', [name]);
      await admin.end();
    },
  };
}
