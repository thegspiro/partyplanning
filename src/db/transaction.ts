import type { Pool, PoolConnection } from 'mysql2/promise';

/** Commits if work resolves and rolls back if it throws. */
export async function inTransaction<T>(
  pool: Pool,
  work: (connection: PoolConnection) => Promise<T>,
): Promise<T> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    connection.release();
    return result;
  } catch (error) {
    // Closing the connection rolls back, even when the connection itself is what failed.
    connection.destroy();
    throw error;
  }
}
