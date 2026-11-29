import AsyncStorage from '@react-native-async-storage/async-storage';
import type { SQLiteDatabase } from 'expo-sqlite';

const LEGACY_KEY = '@safetydriver/alert_history';
const MIGRATION_NAME = 'async-storage-alert-history';
const LEGACY_SESSION_ID = 'legacy-alert-history';
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

export async function migrateLegacyAlertHistory(db: SQLiteDatabase): Promise<void> {
  const completed = await db.getFirstAsync(
    'SELECT name FROM app_migration WHERE name = ?', MIGRATION_NAME,
  );
  if (!completed) {
    const raw = await AsyncStorage.getItem(LEGACY_KEY);
    const events = readLegacyAlerts(raw, Date.now());

    // Initialization owns the connection until this transaction finishes.
    await db.withTransactionAsync(async () => {
      if (events.length) {
        const dates = events.map((event) => event.at).sort();
        // The old format did not record session IDs. Group imported alerts
        // under one synthetic session to satisfy the foreign key.
        await db.runAsync(
          `INSERT INTO monitoring_session (session_id, started_at, ended_at, status)
           VALUES (?, ?, ?, 'completed') ON CONFLICT (session_id) DO NOTHING`,
          LEGACY_SESSION_ID, dates[0], dates[dates.length - 1],
        );
        for (const event of events) {
          await db.runAsync(
            `INSERT INTO alert_event (id, session_id, kind, detail, occurred_at)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
            event.id, LEGACY_SESSION_ID, event.kind, event.detail, event.at,
          );
        }
      }
      await db.runAsync(
        'INSERT INTO app_migration (name) VALUES (?) ON CONFLICT (name) DO NOTHING',
        MIGRATION_NAME,
      );
    });
  }

  // SQLite has committed. A cleanup failure cannot cause deleted alerts to
  // reappear, because the migration marker is already durable.
  try {
    await AsyncStorage.removeItem(LEGACY_KEY);
  } catch (error) {
    console.warn('Could not remove migrated alert history:', error);
  }
}

function readLegacyAlerts(raw: string | null, now: number) {
  if (raw === null) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];

  const events = [];
  for (const value of data) {
    if (!value || typeof value !== 'object') continue;
    const { id, kind, detail, at } = value;
    if (typeof id !== 'string' || typeof detail !== 'string'
        || (kind !== 'eyesClosed' && kind !== 'yawn' && kind !== 'headNod')
        || (typeof at !== 'string' && typeof at !== 'number')) continue;
    const time = new Date(at).getTime();
    if (!Number.isFinite(time) || time < now - THREE_DAYS_MS || time > now) continue;
    events.push({ id, kind, detail, at: new Date(time).toISOString() });
  }
  return events;
}
