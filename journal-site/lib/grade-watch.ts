import crypto from 'node:crypto';

import { getJournalDataByPath, getJournalGroups } from '@/lib/journal';
import { classifyMarkValue } from '@/lib/mark-classifier';
import { describeChange, type JournalChange } from '@/lib/notify-messages';
import { PUBLIC_JOURNAL_REPLACEMENTS } from '@/lib/public-journal-replacements';
import { getSubscriptionStore, normalizedStudentName, SNAPSHOT_REVISION, type MarksSnapshot, type Subscription, type SubscriptionStore } from '@/lib/subscriptions';
import { escapeHtml, sendNotificationText, sendWidget, type NotificationDelivery } from '@/lib/telegram';
import type { JournalData } from '@/lib/types';
import { widgetsEnabledFor } from '@/lib/widget-settings';
import { gradeAlertWidget } from '@/lib/widgets/grade-alert';
import { canCheckJournalGrades } from '@/lib/yandex-disk';

/** Больше этого за один проход не шлём — защита от лавины после сбоя. */
const MAX_MESSAGES_PER_RUN = 60;

/** Не является ключом оценки: diffSnapshots пропускает его при сравнении. */
const SOURCE_MARKER = '__journal_source_and_roster__';
/** Отпечаток списка студентов: номер строки и имя. Тоже не ключ оценки. */
const ROSTER_MARKER = '__roster__';

/** Перестановка строк или переименование листов требует нового исходного снимка. */
function replacementSourceVersion(url: string, data: JournalData): string {
  return crypto.createHash('sha256').update(JSON.stringify([
    url,
    data.students.map((student) => [student.id, normalizedStudentName(student.name)]),
    data.subjects.map((subject) => [subject.sheetName, subject.subjectName]),
  ])).digest('hex');
}

/**
 * Подписки и снимок держатся за номер строки в Excel. Если строки сдвинулись
 * (вставили или убрали студента), под тем же номером теперь другой человек.
 */
function rosterVersion(data: JournalData): string {
  return crypto.createHash('sha256').update(JSON.stringify([
    data.students.map((student) => [student.id, normalizedStudentName(student.name)]),
    data.subjects.map((subject) => subject.subjectName).sort(),
  ])).digest('hex');
}

/** Числовой ID — позиция в Excel; при каждой проверке подписчика сверяем по имени. */
function subscriptionsForCurrentRoster(subscriptions: Subscription[], data: JournalData): Subscription[] {
  const idsByName = new Map<string, number[]>();
  for (const student of data.students) {
    const name = normalizedStudentName(student.name);
    if (!name) continue;
    const ids = idsByName.get(name) ?? [];
    ids.push(student.id);
    idsByName.set(name, ids);
  }

  const resolved = new Map<string, Subscription>();
  for (const subscription of subscriptions) {
    const ids = idsByName.get(normalizedStudentName(subscription.studentName));
    // Пустое или неоднозначное имя нельзя безопасно привязать к чужой строке.
    if (ids?.length !== 1) continue;

    const studentId = ids[0];
    const key = JSON.stringify([subscription.chatId, studentId]);
    const previous = resolved.get(key);
    if (!previous) {
      resolved.set(key, { ...subscription, studentId });
      continue;
    }

    // Старый и новый ID одной подписки могут сосуществовать после смены файла.
    // Объединяем предметы, чтобы не отправлять два одинаковых сообщения в чат.
    previous.subjects = previous.subjects.length && subscription.subjects.length
      ? [...new Set([...previous.subjects, ...subscription.subjects])]
      : [];
  }
  return [...resolved.values()];
}

/**
 * Ключ клетки журнала. Собирается через JSON, а не через разделитель:
 * в названии предмета может встретиться что угодно, и любой символ-разделитель
 * рано или поздно ломает разбор обратно.
 */
function snapshotKey(studentId: number, subject: string, column: string, occurrence?: number): string {
  return JSON.stringify(occurrence ? [studentId, subject, column, occurrence] : [studentId, subject, column]);
}

function parseSnapshotKey(key: string): { studentId: number; subject: string; column: string; occurrence?: number } | null {
  try {
    const parsed = JSON.parse(key) as unknown;
    if (!Array.isArray(parsed) || (parsed.length !== 3 && parsed.length !== 4)) {
      return null;
    }

    const [studentId, subject, column, occurrence] = parsed;
    if (occurrence !== undefined && (!Number.isInteger(occurrence) || occurrence < 2)) return null;
    if (typeof studentId !== 'number' || typeof subject !== 'string' || typeof column !== 'string') {
      return null;
    }

    return { studentId, subject, column, occurrence };
  } catch {
    return null;
  }
}

/** Собирает все заполненные клетки журнала в плоскую карту для сравнения. */
export function buildSnapshot(data: JournalData): MarksSnapshot {
  const marks: MarksSnapshot = {};

  for (const student of data.students) {
    for (const subject of student.subjects) {
      const positions = new Map<string, number>();
      for (const grade of subject.grades) {
        const position = grade.occurrence ?? (positions.get(grade.label) ?? 0) + 1;
        positions.set(grade.label, position);
        const value = grade.value.trim();
        if (!value) {
          continue;
        }
        marks[snapshotKey(student.id, subject.subjectName, grade.label, position > 1 ? position : undefined)] = value;
      }
    }
  }

  return marks;
}

/** Ищет, что изменилось между двумя снимками. */
export function diffSnapshots(
  previous: MarksSnapshot,
  current: MarksSnapshot,
  studentNames: Map<number, string>,
): JournalChange[] {
  const changes: JournalChange[] = [];
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);

  for (const key of keys) {
    const before = previous[key] ?? '';
    const after = current[key] ?? '';
    if (before === after || markKey(before) === markKey(after)) {
      continue;
    }

    const parsed = parseSnapshotKey(key);
    if (!parsed) {
      continue;
    }

    changes.push({
      studentId: parsed.studentId,
      studentName: studentNames.get(parsed.studentId) ?? 'Студент',
      subject: parsed.subject,
      columnLabel: parsed.column,
      ...(parsed.occurrence ? { occurrence: parsed.occurrence } : {}),
      before,
      after,
    });
  }

  return changes;
}

/** Подходит ли изменение под подписку: все предметы или конкретный список. */
export function matchesSubscription(subscription: Subscription, change: JournalChange): boolean {
  if (subscription.studentId !== change.studentId) {
    return false;
  }
  if (!subscription.subjects.length) {
    return true;
  }
  return subscription.subjects.includes(change.subject);
}

export interface WatchResult {
  groupId: string;
  groupName: string;
  /** Первый проход после запуска: снимок сохранён, сообщения не слались. */
  baseline: boolean;
  changes: number;
  messages: number;
  /** Telegram явно отказал в отправке. */
  failed?: number;
  /** Telegram не подтвердил доставку. Повторять нельзя из-за риска дубля. */
  uncertain?: number;
  /** Сколько отметок будут проверены повторно на следующем проходе. */
  pending?: number;
  /** Сколько сообщений не отправили, потому что этот чат уже получал то же самое. */
  duplicates?: number;
  /** Сколько отметок только «переехали» в соседний столбец (поправили дату занятия). */
  moved?: number;
  /** Журнал перестроили (вставили строки, поменяли даты): снимок обновлён молча. */
  restructured?: boolean;
}

/** Если за проход изменилась такая доля уже стоявших отметок, журнал перестроили, а не заполняли. */
const RESTRUCTURE_SHARE = 0.2;
const RESTRUCTURE_MIN_CHANGES = 10;

function markKey(value: string): string {
  const { tone } = classifyMarkValue(value);
  if (tone === 'empty') return '';
  if (tone === 'absence') return 'н';
  if (tone === 'valid-absence') return 'н/у';
  if (tone === 'electronic-absence') return 'эн';
  return value.replace(/ /g, ' ').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, '');
}

/**
 * Отпечаток уведомления: группа, студент по имени, предмет, занятие и новая отметка.
 * Одно и то же событие один чат получает один раз, даже если журнал «мигнул»
 * старой копией или два прохода совпали по времени.
 */
export function notificationFingerprint(groupId: string, change: JournalChange): string {
  return crypto.createHash('sha256').update(JSON.stringify([
    groupId,
    normalizedStudentName(change.studentName),
    change.subject.trim(),
    change.columnLabel.trim(),
    markKey(change.after),
    ...(change.occurrence ? [change.occurrence] : []),
  ])).digest('hex').slice(0, 40);
}

/**
 * Отметка ушла из одного столбца и такая же появилась в другом у того же
 * студента по тому же предмету: поправили дату занятия, новой оценки нет.
 */
export function movedMarks(changes: JournalChange[]): Set<JournalChange> {
  const removed = new Map<string, JournalChange[]>();
  for (const change of changes) {
    if (markKey(change.before) && !markKey(change.after)) {
      const key = JSON.stringify([change.studentId, change.subject, markKey(change.before)]);
      const entries = removed.get(key) ?? [];
      entries.push(change);
      removed.set(key, entries);
    }
  }

  const moved = new Set<JournalChange>();
  for (const change of changes) {
    if (markKey(change.before) || !markKey(change.after)) continue;
    const key = JSON.stringify([change.studentId, change.subject, markKey(change.after)]);
    const original = removed.get(key)?.pop();
    if (original) {
      // Обе стороны переноса, иначе исчезнувшая «н» станет ложной отработкой.
      moved.add(original);
      moved.add(change);
    }
  }
  return moved;
}

/** Изменились или пропали многие из уже стоявших отметок — значит, журнал перестроили. */
export function looksRestructured(previous: MarksSnapshot, changes: JournalChange[]): boolean {
  const existing = Object.entries(previous).filter(([key, value]) => !key.startsWith('__') && value.trim()).length;
  const disturbed = changes.filter((change) => change.before.trim()).length;
  return disturbed >= RESTRUCTURE_MIN_CHANGES && disturbed >= existing * RESTRUCTURE_SHARE;
}

function revisionOf(snapshot: MarksSnapshot): string {
  return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

interface Alert {
  key: string;
  fingerprint: string;
  change: JournalChange;
  text: string;
}

/** При ошибке сверки пропускаем отправку до следующего прохода. */
async function reserve(store: SubscriptionStore, chatId: number, alerts: Alert[], pending: Set<string>) {
  if (store.claimNotifications) {
    try {
      const claimed = new Set(await store.claimNotifications(chatId, alerts.map((item) => item.fingerprint)));
      return { accepted: alerts.filter((item) => claimed.has(item.fingerprint)), duplicates: alerts.length - claimed.size };
    } catch {
      for (const item of alerts) pending.add(item.key);
      console.warn('[уведомления] База не подтвердила резерв. Сверка отложена.');
      return { accepted: [], duplicates: 0 };
    }
  }
  if (!store.claimNotification) return { accepted: alerts, duplicates: 0 };
  const claimed: Alert[] = [];
  let duplicates = 0;
  for (const item of alerts) {
    try {
      if (await store.claimNotification(chatId, item.fingerprint)) claimed.push(item);
      else duplicates++;
    } catch {
      pending.add(item.key);
      console.warn('[уведомления] База не подтвердила резерв. Сверка отложена.');
    }
  }
  return { accepted: claimed, duplicates };
}

function lessonLabel(change: JournalChange): string {
  return change.columnLabel + (change.occurrence ? ` · №${change.occurrence}` : '');
}

/** Один текст на чат и группу. Запас под итоговую строку и лимит Telegram. */
function alertText(groupName: string, alerts: Alert[]): string {
  if (alerts.length === 1) {
    const { text, change } = alerts[0];
    return escapeHtml(`${text} · ${lessonLabel(change)}`);
  }
  const multiple = new Set(alerts.map(({ change }) => change.studentId)).size > 1;
  let text = `📚 ${groupName} · изменений в журнале — ${alerts.length}`;
  for (const [index, { change }] of alerts.entries()) {
    const name = multiple ? `${change.studentName} · ` : '';
    const before = change.before ? change.before + ' → ' : '';
    const line = `\n• ${name}${change.subject} (${lessonLabel(change)}) — ${before}${change.after || 'снято'}`;
    if (text.length + line.length > 3900) {
      text += `\nЕщё изменений в журнале — ${alerts.length - index}.`;
      break;
    }
    text += line;
  }
  return escapeHtml(text);
}

async function deliver(chatId: number, groupName: string, data: JournalData, alerts: Alert[]): Promise<NotificationDelivery> {
  if (alerts.length === 1 && await widgetsEnabledFor(chatId)) {
    const widget = gradeAlertWidget(alerts[0].change, data);
    if (widget) {
      const delivery = await sendWidget(chatId, widget);
      if (delivery !== 'failed') return delivery;
    }
  }
  return sendNotificationText(chatId, alertText(groupName, alerts));
}

/**
 * Сверяет журнал одной группы с прошлым снимком и рассылает уведомления.
 *
 * Первый проход, когда прошлого снимка ещё нет, только запоминает состояние:
 * иначе подписчику прилетели бы разом все оценки за семестр.
 */
export async function watchGroup(groupId: string, groupName: string, data: JournalData): Promise<WatchResult> {
  const store = getSubscriptionStore();
  const replacement = PUBLIC_JOURNAL_REPLACEMENTS.find((source) => source.groupId === groupId);
  const current = buildSnapshot(data);
  current[ROSTER_MARKER] = rosterVersion(data);
  if (replacement) {
    current[SOURCE_MARKER] = replacementSourceVersion(replacement.url, data);
  }
  const revision = revisionOf(current);
  const previous = store.readForWatch
    ? await store.readForWatch(groupId, revision)
    : await store.readSnapshot(groupId);
  if (previous === 'unchanged') {
    return { groupId, groupName, baseline: false, changes: 0, messages: 0, pending: 0 };
  }
  const save = async () => {
    // При отложенных отправках отпечаток должен описывать сохранённую версию.
    current[SNAPSHOT_REVISION] = revisionOf(current);
    await store.writeSnapshot(groupId, current);
  };

  if (!previous || previous === 'stale' || (replacement && previous[SOURCE_MARKER] !== current[SOURCE_MARKER])) {
    await save();
    return { groupId, groupName, baseline: true, changes: 0, messages: 0 };
  }

  const studentNames = new Map(data.students.map((student) => [student.id, student.name]));
  const changes = diffSnapshots(previous, current, studentNames);
  // Старый снимок без отпечатка списка просто его получит.
  const rosterMoved = Boolean(previous[ROSTER_MARKER]) && previous[ROSTER_MARKER] !== current[ROSTER_MARKER];

  if (!changes.length && !rosterMoved) {
    if (previous[SNAPSHOT_REVISION] !== revision) await save();
    return { groupId, groupName, baseline: false, changes: 0, messages: 0, pending: 0 };
  }

  // Вставленная строка или поправленные даты сдвигают отметки: это не новые
  // оценки, и рассылать их заново нельзя. Снимок просто становится новым.
  if (rosterMoved || looksRestructured(previous, changes)) {
    console.warn(`[уведомления] Журнал «${groupName}» перестроен (${changes.length} изменений) — снимок обновлён без рассылки.`);
    await save();
    return { groupId, groupName, baseline: true, changes: changes.length, messages: 0, restructured: true };
  }

  const moved = movedMarks(changes);
  const savedSubscriptions = await store.listByGroup(groupId);
  const subscriptions = subscriptionsForCurrentRoster(savedSubscriptions, data);
  const byChat = new Map<number, Alert[]>();
  let attempts = 0;
  let sent = 0;
  let failed = 0;
  let uncertain = 0;
  let duplicates = 0;
  const pending = new Set<string>();

  for (const change of changes) {
    if (moved.has(change)) {
      continue;
    }

    const text = describeChange(change);
    if (!text) {
      continue;
    }
    const key = snapshotKey(change.studentId, change.subject, change.columnLabel, change.occurrence);
    const alert = { key, change, text, fingerprint: notificationFingerprint(groupId, change) };
    for (const subscription of subscriptions) {
      if (!matchesSubscription(subscription, change)) continue;
      const alerts = byChat.get(subscription.chatId) ?? [];
      alerts.push(alert);
      byChat.set(subscription.chatId, alerts);
    }
  }

  for (const [chatId, alerts] of byChat) {
    if (attempts >= MAX_MESSAGES_PER_RUN) {
      for (const item of alerts) pending.add(item.key);
      continue;
    }
    const { accepted: claimed, duplicates: skipped } = await reserve(store, chatId, alerts, pending);
    duplicates += skipped;
    if (!claimed.length) continue;

    attempts += 1;
    let delivery: NotificationDelivery = 'retry';
    try {
      delivery = await deliver(chatId, groupName, data, claimed);
    } catch {
      console.error('[уведомления] Не удалось подготовить сообщение.');
    }

    if (delivery === 'sent') sent += 1;
    else if (delivery === 'unknown') uncertain += 1;
    else {
      failed += 1;
      if (delivery !== 'retry') continue;
      for (const item of claimed) {
        try {
          await store.releaseNotification?.(chatId, item.fingerprint);
          pending.add(item.key);
        } catch {
          console.error('[уведомления] Не удалось снять резерв отправки.');
        }
      }
    }
  }

  // Оставляем старое значение только для отложенных отметок. Получившие
  // уведомление чаты при следующей проверке отсеются по отпечатку.
  for (const key of pending) {
    if (previous[key] === undefined) delete current[key];
    else current[key] = previous[key];
  }
  await save();

  return {
    groupId, groupName, baseline: false, changes: changes.length, messages: sent,
    failed, uncertain, pending: pending.size, duplicates, moved: moved.size / 2,
  };
}

interface GradeWatchRun {
  at: number;
  results: WatchResult[];
  skipped: string[];
}

interface GradeWatchRuntime {
  running: Promise<WatchResult[]> | null;
  /** Последний проход — для владельца бота (команда /notify_status). */
  lastRun: GradeWatchRun | null;
}

/** Общее на процесс: таймер обновления и бот могут жить в разных сборках Next.js. */
function gradeWatchRuntime(): GradeWatchRuntime {
  const store = globalThis as typeof globalThis & { [key: symbol]: GradeWatchRuntime | undefined };
  const key = Symbol.for('journal.gradeWatch.runtime');
  store[key] ??= { running: null, lastRun: null };
  return store[key];
}

export function lastGradeWatchRun(): GradeWatchRun | null {
  return gradeWatchRuntime().lastRun;
}

async function executeGradeWatch(): Promise<WatchResult[]> {
  const groups = await getJournalGroups();
  const results: WatchResult[] = [];
  const skipped: string[] = [];

  for (const group of groups) {
    try {
      const data = canCheckJournalGrades(group.filePath) ? await getJournalDataByPath(group.filePath) : null;
      if (!data || !canCheckJournalGrades(group.filePath)) {
        skipped.push(group.groupName);
        continue;
      }
      results.push(await watchGroup(group.id, group.groupName, data));
    } catch (error) {
      skipped.push(group.groupName);
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[уведомления] Группа «${group.groupName}» пропущена: ${message}`);
    }
  }

  gradeWatchRuntime().lastRun = { at: Date.now(), results, skipped };
  return results;
}

/**
 * Проходит по всем группам. Вызывается после обновления журналов.
 * Пока идёт проход, второй не начинается: оба сверились бы с одним и тем же
 * старым снимком и разослали бы одни и те же оценки дважды.
 */
export function runGradeWatch(): Promise<WatchResult[]> {
  const state = gradeWatchRuntime();
  state.running ??= executeGradeWatch().finally(() => {
    state.running = null;
  });
  return state.running;
}
