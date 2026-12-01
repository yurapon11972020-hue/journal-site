import { timingSafeEqual } from 'node:crypto';

import { NextResponse } from 'next/server';
import { Pool } from 'pg';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type ImportBody = {
  dryRun?: boolean;
  subscriptions: unknown[];
  lectureSubscriptions: unknown[];
  botChats: unknown[];
  gradeNotifications: unknown[];
};

const TABLES = [
  {
    key: 'subscriptions',
    table: 'subscriptions',
    sql: `INSERT INTO subscriptions (chat_id, group_id, student_id, student_name, subjects, created_at)
      SELECT chat_id, group_id, student_id, student_name, subjects, created_at
      FROM jsonb_to_recordset($1::jsonb) AS row(
        chat_id bigint, group_id text, student_id integer, student_name text,
        subjects text[], created_at timestamptz
      ) ON CONFLICT DO NOTHING`,
  },
  {
    key: 'lectureSubscriptions',
    table: 'lecture_subscriptions',
    sql: `INSERT INTO lecture_subscriptions (chat_id, group_name, video, lecture, created_at)
      SELECT chat_id, group_name, video, lecture, created_at
      FROM jsonb_to_recordset($1::jsonb) AS row(
        chat_id bigint, group_name text, video boolean, lecture boolean, created_at timestamptz
      ) ON CONFLICT DO NOTHING`,
  },
  {
    key: 'botChats',
    table: 'bot_chats',
    sql: `INSERT INTO bot_chats (chat_id, created_at, last_seen_at)
      SELECT chat_id, created_at, last_seen_at
      FROM jsonb_to_recordset($1::jsonb) AS row(
        chat_id bigint, created_at timestamptz, last_seen_at timestamptz
      ) ON CONFLICT DO NOTHING`,
  },
  {
    key: 'gradeNotifications',
    table: 'grade_notifications',
    sql: `INSERT INTO grade_notifications (chat_id, fingerprint, sent_at)
      SELECT chat_id, fingerprint, sent_at
      FROM jsonb_to_recordset($1::jsonb) AS row(
        chat_id bigint, fingerprint text, sent_at timestamptz
      ) ON CONFLICT DO NOTHING`,
  },
] as const;

function authorized(request: Request): boolean {
  const expected = process.env.JOURNAL_SUPABASE_IMPORT_SECRET_20261201;
  const received = request.headers.get('x-journal-import-secret');
  if (!expected || !received) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

function validBody(value: unknown): value is ImportBody {
  if (!value || typeof value !== 'object') return false;
  const body = value as Record<string, unknown>;
  return (body.dryRun === undefined || typeof body.dryRun === 'boolean') &&
    TABLES.every(({ key }) => Array.isArray(body[key]) && body[key].length <= 200);
}

/** One-time reconciliation of the journal bot's Netlify records into its Render database. */
export async function POST(request: Request) {
  if (!authorized(request)) return NextResponse.json({ ok: false }, { status: 404 });
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) return NextResponse.json({ ok: false, error: 'database_unavailable' }, { status: 503 });

  let body: ImportBody;
  try {
    const raw = await request.text();
    if (Buffer.byteLength(raw) > 250_000) throw new Error('payload_too_large');
    const parsed: unknown = JSON.parse(raw);
    if (!validBody(parsed)) throw new Error('invalid_payload');
    body = parsed;
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid_payload' }, { status: 400 });
  }

  const pool = new Pool({
    connectionString,
    ssl: connectionString.includes('sslmode=disable') ? undefined : { rejectUnauthorized: false },
    max: 1,
    connectionTimeoutMillis: 10_000,
  });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const before: Record<string, number> = {};
      const inserted: Record<string, number> = {};
      for (const { key, table, sql } of TABLES) {
        const count = await client.query<{ count: string }>(`SELECT count(*) FROM ${table}`);
        before[key] = Number(count.rows[0].count);
        const result = await client.query(sql, [JSON.stringify(body[key])]);
        inserted[key] = result.rowCount ?? 0;
      }
      await client.query(body.dryRun ? 'ROLLBACK' : 'COMMIT');
      return NextResponse.json({ ok: true, dryRun: Boolean(body.dryRun), before, inserted }, {
        headers: { 'cache-control': 'no-store' },
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('[journal-import] Не удалось перенести записи:', error);
    return NextResponse.json({ ok: false, error: 'import_failed' }, { status: 503 });
  } finally {
    await pool.end();
  }
}
