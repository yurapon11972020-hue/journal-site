import { timingSafeEqual } from 'node:crypto';

import { NextResponse } from 'next/server';
import { Pool } from 'pg';

import { getBroadcastStore } from '@/lib/broadcast-store';
import { getBotToken } from '@/lib/telegram';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CAMPAIGN = 'journal-restored-on-render-2026-12-01';
const MESSAGE = [
  '📢 Журнал снова работает!',
  '',
  'Новый адрес: https://journal-site-yfev.onrender.com/',
  'Сохрани ссылку: старый адрес Netlify больше не работает.',
  '',
  'Бот и уведомления для доступных групп работают. Два журнала пока временно недоступны из-за ссылок на файлы Яндекс.Диска — их восстанавливаем.',
].join('\n');
const BATCH_SIZE = 20;

type DeliveryState = 'sent' | 'pending' | 'failed' | 'uncertain';
type Outcome = { state: DeliveryState; error?: string; retryAfter?: number };

let pool: Pool | null = null;

function database(): Pool {
  if (pool) return pool;
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error('DATABASE_URL не задан');
  pool = new Pool({
    connectionString: url,
    ssl: url.includes('sslmode=disable') ? undefined : { rejectUnauthorized: false },
    max: 2,
  });
  pool.on('error', (error) => console.error('[announcement] Database error:', error.message));
  return pool;
}

function authorized(request: Request): boolean {
  const expected = process.env.JOURNAL_NOTICE_SECRET_20261201?.trim() ?? '';
  const received = request.headers.get('x-journal-notice-secret') ?? '';
  if (expected.length < 32 || received.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

async function ensureTables(): Promise<void> {
  await database().query(`
    CREATE TABLE IF NOT EXISTS journal_announcement_campaigns (
      campaign_key TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS journal_announcement_deliveries (
      campaign_key TEXT NOT NULL REFERENCES journal_announcement_campaigns(campaign_key),
      chat_id BIGINT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      sent_at TIMESTAMPTZ,
      last_error TEXT,
      PRIMARY KEY (campaign_key, chat_id)
    );
  `);
}

async function snapshotRecipients(): Promise<void> {
  // This initializes bot_chats, including older users imported from subscriptions.
  await getBroadcastStore().listRecipientChatIds();
  await ensureTables();
  const client = await database().connect();
  try {
    await client.query('BEGIN');
    const created = await client.query(
      `INSERT INTO journal_announcement_campaigns (campaign_key, message)
       VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING campaign_key`,
      [CAMPAIGN, MESSAGE],
    );
    if (created.rowCount === 1) {
      await client.query(
        `INSERT INTO journal_announcement_deliveries (campaign_key, chat_id)
         SELECT $1, chat_id FROM bot_chats WHERE chat_id > 0`,
        [CAMPAIGN],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function status() {
  await ensureTables();
  const result = await database().query<{
    total: string; sent: string; pending: string; sending: string; failed: string; uncertain: string;
  }>(`SELECT count(*) AS total,
      count(*) FILTER (WHERE state = 'sent') AS sent,
      count(*) FILTER (WHERE state = 'pending') AS pending,
      count(*) FILTER (WHERE state = 'sending') AS sending,
      count(*) FILTER (WHERE state = 'failed') AS failed,
      count(*) FILTER (WHERE state = 'uncertain') AS uncertain
    FROM journal_announcement_deliveries WHERE campaign_key = $1`, [CAMPAIGN]);
  const row = result.rows[0];
  return {
    total: Number(row.total), sent: Number(row.sent), pending: Number(row.pending),
    sending: Number(row.sending), failed: Number(row.failed), uncertain: Number(row.uncertain),
  };
}

async function sendToChat(chatId: number): Promise<Outcome> {
  let response: Response;
  try {
    response = await fetch(`https://api.telegram.org/bot${getBotToken()}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: MESSAGE, disable_web_page_preview: true }),
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    });
  } catch (error) {
    return { state: 'uncertain', error: error instanceof Error ? error.message : 'network error' };
  }

  const body = (await response.json().catch(() => null)) as {
    ok?: boolean; description?: string; parameters?: { retry_after?: number };
  } | null;
  if (response.ok && body?.ok) return { state: 'sent' };
  const error = body?.description ?? `HTTP ${response.status}`;
  if (response.status === 429) {
    return { state: 'pending', error, retryAfter: Math.max(5, body?.parameters?.retry_after ?? 30) };
  }
  if (response.status >= 500) return { state: 'pending', error, retryAfter: 30 };
  if (response.ok) return { state: 'uncertain', error };
  return { state: 'failed', error };
}

async function drainBatch() {
  const result = await getBroadcastStore().withWorkerLock(async () => {
    await database().query(`UPDATE journal_announcement_deliveries
      SET state = 'uncertain', last_error = 'Отправка прервалась; результат неизвестен'
      WHERE campaign_key = $1 AND state = 'sending' AND available_at < now() - interval '2 minutes'`, [CAMPAIGN]);
    const claimed = await database().query<{ chat_id: string }>(`WITH next AS (
        SELECT chat_id FROM journal_announcement_deliveries
        WHERE campaign_key = $1 AND state = 'pending' AND available_at <= now() AND attempts < 3
        ORDER BY chat_id FOR UPDATE SKIP LOCKED LIMIT $2
      )
      UPDATE journal_announcement_deliveries d
      SET state = 'sending', attempts = d.attempts + 1, available_at = now()
      FROM next
      WHERE d.campaign_key = $1 AND d.chat_id = next.chat_id
      RETURNING d.chat_id`, [CAMPAIGN, BATCH_SIZE]);
    const chats = claimed.rows.map((row) => Number(row.chat_id));
    const batch = { claimed: chats.length, sent: 0, failed: 0, pending: 0, uncertain: 0 };
    for (let offset = 0; offset < chats.length; offset += 4) {
      await Promise.all(chats.slice(offset, offset + 4).map(async (chatId) => {
        const outcome = await sendToChat(chatId);
        await database().query(`UPDATE journal_announcement_deliveries
          SET state = $3, sent_at = CASE WHEN $3 = 'sent' THEN now() ELSE sent_at END,
              available_at = now() + ($4::integer * interval '1 second'),
              last_error = $5
          WHERE campaign_key = $1 AND chat_id = $2 AND state = 'sending'`,
        [CAMPAIGN, chatId, outcome.state, outcome.retryAfter ?? 0, outcome.error?.slice(0, 200) ?? null]);
        batch[outcome.state] += 1;
      }));
      if (offset + 4 < chats.length) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return batch;
  });
  return result ?? { claimed: 0, sent: 0, failed: 0, pending: 0, uncertain: 0, busy: true };
}

export async function GET(request: Request) {
  if (!authorized(request)) return new Response(null, { status: 404 });
  try {
    const recipients = await getBroadcastStore().listRecipientChatIds();
    return NextResponse.json({ campaign: CAMPAIGN, message: MESSAGE, knownChats: recipients.length, status: await status() });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Unknown error' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  if (!authorized(request)) return new Response(null, { status: 404 });
  try {
    await snapshotRecipients();
    const batch = await drainBatch();
    return NextResponse.json({ campaign: CAMPAIGN, batch, status: await status() });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Unknown error' }, { status: 500 });
  }
}
