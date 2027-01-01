import { NextResponse } from 'next/server';

import { lastGradeWatchRun } from '@/lib/grade-watch';
import { getJournalGroups } from '@/lib/journal';
import { getSubscriptionStore } from '@/lib/subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Проверка уведомлений: подключена ли база и что в ней лежит.
 *
 * Ничего секретного не отдаёт — ни строки подключения, ни номеров чатов,
 * только количества, — поэтому страницу можно открывать спокойно.
 */
export async function GET() {
  const configured = Boolean(process.env.DATABASE_URL?.trim());

  try {
    const store = getSubscriptionStore();
    const groups = await getJournalGroups();

    let subscriptions = 0;
    let watched = 0;

    if (store.counts) {
      ({ subscriptions, watched } = await store.counts(groups.map((group) => group.id)));
    } else {
      for (const group of groups) {
        subscriptions += (await store.listByGroup(group.id)).length;
        if (await store.readSnapshot(group.id)) watched += 1;
      }
    }

    const lastCheck = lastGradeWatchRun();
    const skipped = lastCheck?.skipped.length ?? 0;
    const pending = lastCheck?.results.reduce((sum, item) => sum + (item.pending ?? 0), 0) ?? 0;
    return NextResponse.json({
      ok: true,
      storage: configured ? 'база' : 'память',
      warning: configured
        ? undefined
        : 'DATABASE_URL не задан: подписки пропадут при перезапуске сервиса.',
      subscriptions,
      groups: groups.length,
      // Сколько групп уже под наблюдением. Пока группа не попала в снимок,
      // уведомления по ней не приходят — это нормально в первые минуты.
      watchedGroups: watched,
      lastGradeCheck: lastCheck ? {
        at: new Date(lastCheck.at).toISOString(),
        groups: lastCheck.results.length,
        sent: lastCheck.results.reduce((sum, item) => sum + item.messages, 0),
        pending, skipped,
        failed: lastCheck.results.reduce((sum, item) => sum + (item.failed ?? 0), 0),
        uncertain: lastCheck.results.reduce((sum, item) => sum + (item.uncertain ?? 0), 0),
        baselines: lastCheck.results.filter((item) => item.baseline).length,
      } : null,
      next_step:
        skipped || pending
          ? 'Часть групп или отметок ждёт повторной проверки.'
          : !lastCheck || watched < groups.length
          ? 'Часть групп ещё не в снимке — подожди очередное обновление журнала (до 5 минут).'
          : 'Всё готово: изменения в журнале будут доходить до подписчиков.',
    });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        storage: configured ? 'база' : 'память',
        error: 'Не удалось проверить журналы и подписки.',
        next_step: configured
          ? 'Проверь доступность источников и лимиты базы данных.'
          : 'Добавь DATABASE_URL в Render → Environment.',
      },
      { status: 500 },
    );
  }
}
