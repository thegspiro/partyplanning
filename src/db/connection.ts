import mysql, { type ConnectionOptions, type Pool } from 'mysql2/promise';
import type { DatabaseConfig } from '../config.ts';

const CONNECT_TIMEOUT_MS = 3000;

export function connectionOptions(config: DatabaseConfig): ConnectionOptions {
  return {
    host: config.host,
    port: config.port,
    database: config.name,
    user: config.user,
    password: config.password,
    charset: 'utf8mb4_0900_ai_ci',
    // Every DATETIME in the schema is UTC.
    timezone: 'Z',
    connectTimeout: CONNECT_TIMEOUT_MS,
    // MySQL 8.4's default login needs the server's public key when there is no TLS. Fetching
    // it is safe on the private Compose network. A database reached over any other network
    // needs verified TLS instead, which is not supported yet (see README.md).
    allowPublicKeyRetrieval: true,
  };
}

export function createPool(config: DatabaseConfig): Pool {
  return mysql.createPool(connectionOptions(config));
}
