import type { PgListen } from '@uncage/hub';
import pg from 'pg';

/** Dedicated LISTEN connection. The hub polls as a fallback while it reconnects. */
export function postgresListen(connectionString: string): PgListen {
  return async (channel, onPayload) => {
    let client: pg.Client | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopping = false;

    function schedule() {
      if (stopping || retry) return;
      retry = setTimeout(() => {
        retry = undefined;
        void connect().catch((error: unknown) => {
          console.error('Postgres LISTEN reconnect failed', error);
          schedule();
        });
      }, 1000);
      retry.unref();
    }

    async function connect() {
      const connection = new pg.Client({ connectionString });
      client = connection;
      connection.on('notification', (message) => {
        if (message.channel === channel && message.payload) onPayload(message.payload);
      });
      connection.on('error', (error) => {
        console.error('Postgres LISTEN connection failed', error);
        void connection.end().catch(() => undefined);
        schedule();
      });
      try {
        await connection.connect();
        await connection.query(`LISTEN "${channel.replaceAll('"', '""')}"`);
      } catch (error) {
        await connection.end().catch(() => undefined);
        throw error;
      }
    }

    try {
      await connect();
    } catch (error) {
      stopping = true;
      clearTimeout(retry);
      throw error;
    }
    return async () => {
      stopping = true;
      clearTimeout(retry);
      await client?.end();
    };
  };
}
