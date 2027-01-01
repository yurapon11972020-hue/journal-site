import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getSubscriptionStore, setSubscriptionStoreForTests, SNAPSHOT_REVISION, type SubscriptionStore } from '@/lib/subscriptions';

/**
 * Проверка хранилища на настоящем Postgres.
 *
 * Запускается, только если задан TEST_DATABASE_URL — на обычном прогоне
 * тестов и в CI базы нет, и эти проверки пропускаются.
 */
const url = process.env.TEST_DATABASE_URL?.trim();
const runIf = url ? describe : describe.skip;

runIf('хранилище подписок в Postgres', () => {
  let store: SubscriptionStore;

  beforeAll(() => {
    process.env.DATABASE_URL = url;
    setSubscriptionStoreForTests(null);
    store = getSubscriptionStore();
  });

  afterAll(() => {
    setSubscriptionStoreForTests(null);
    delete process.env.DATABASE_URL;
  });

  it('создаёт таблицы сама и сохраняет подписку', async () => {
    await store.save({
      chatId: 4242,
      groupId: 'g-test',
      studentId: 7,
      studentName: 'Иванов Иван Иванович',
      subjects: [],
    });

    const byGroup = await store.listByGroup('g-test');
    expect(byGroup).toHaveLength(1);
    expect(byGroup[0].chatId).toBe(4242);
    expect(byGroup[0].studentName).toBe('Иванов Иван Иванович');
    expect(byGroup[0].subjects).toEqual([]);
  });

  it('повторное сохранение обновляет, а не плодит копии', async () => {
    await store.save({
      chatId: 4242,
      groupId: 'g-test',
      studentId: 7,
      studentName: 'Иванов Иван Иванович',
      subjects: ['Физ-ра «А» | 1/2', 'Алгебра'],
    });

    const byChat = await store.listByChat(4242);
    expect(byChat).toHaveLength(1);
    expect(byChat[0].subjects).toEqual(['Физ-ра «А» | 1/2', 'Алгебра']);
  });

  it('снимок журнала переживает запись и чтение', async () => {
    const marks = { '[7,"Алгебра","3 сен"]': '5', '[8,"Физика","5 сен"]': 'н' };

    await store.writeSnapshot('g-test', marks);
    expect(await store.readSnapshot('g-test')).toEqual(marks);

    await store.writeSnapshot('g-test', { '[7,"Алгебра","3 сен"]': '4' });
    expect(await store.readSnapshot('g-test')).toEqual({ '[7,"Алгебра","3 сен"]': '4' });
  });

  it('снимок неизвестной группы читается как пусто', async () => {
    expect(await store.readSnapshot('нет-такой-группы')).toBeNull();
  });

  it('передаёт только изменившиеся снимки, после суток простоя требует тихой сверки', async () => {
    const pool = new Pool({ connectionString: url });
    const id = 'watch-snapshot-test';
    const age = (hours: number) => pool.query(
      "UPDATE journal_snapshots SET taken_at = now() - $2 * interval '1 hour' WHERE group_id = $1", [id, hours],
    );
    try {
      await store.writeSnapshot(id, { old: '5' });
      expect(await store.readForWatch?.(id, 'a')).toBe('stale');
      const current = { old: '5', [SNAPSHOT_REVISION]: 'a' };
      await store.writeSnapshot(id, current);
      expect(await store.readForWatch?.(id, 'b')).toEqual(current);
      await age(20);
      expect(await store.readForWatch?.(id, 'a')).toBe('unchanged');
      const { rows } = await pool.query("SELECT taken_at > now() - interval '1 minute' AS fresh FROM journal_snapshots WHERE group_id = $1", [id]);
      expect(rows[0].fresh).toBe(true);
      await age(25);
      expect(await store.readForWatch?.(id, 'b')).toBe('stale');
      expect(await store.counts?.([id])).toEqual({ subscriptions: 0, watched: 1 });
    } finally {
      await pool.end();
    }
  });

  it('резервирует сводку атомарно, второй проход получает только новые отметки', async () => {
    const results = await Promise.all([
      store.claimNotifications?.(4242, ['a', 'b', 'c']),
      store.claimNotifications?.(4242, ['c', 'b', 'a']),
    ]);
    expect(results.flat().sort()).toEqual(['a', 'b', 'c']);
    expect(results.some((result) => result?.length === 3)).toBe(true);
    expect(await store.claimNotifications?.(4242, ['a', 'b', 'd'])).toEqual(['d']);
  });

  it('помнит отправленные уведомления: одно событие чат получает один раз', async () => {
    expect(await store.claimNotification?.(4242, 'отпечаток-1')).toBe(true);
    expect(await store.claimNotification?.(4242, 'отпечаток-1')).toBe(false);
    expect(await store.claimNotification?.(4243, 'отпечаток-1')).toBe(true);
    // Два одновременных прохода: отправит только один.
    const both = await Promise.all([store.claimNotification?.(4242, 'отпечаток-2'), store.claimNotification?.(4242, 'отпечаток-2')]);
    expect(both.filter(Boolean)).toHaveLength(1);
  });

  it('отписка убирает запись', async () => {
    await store.remove(4242, 'g-test', 7);
    expect(await store.listByGroup('g-test')).toHaveLength(0);
  });
});
