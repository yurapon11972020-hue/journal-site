import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildSnapshot, lastGradeWatchRun, looksRestructured, movedMarks, runGradeWatch, watchGroup } from '@/lib/grade-watch';
import type { JournalChange } from '@/lib/notify-messages';
import { setSubscriptionStoreForTests, type MarksSnapshot, type Subscription, type SubscriptionStore } from '@/lib/subscriptions';
import type { JournalData, StudentRecord } from '@/lib/types';
import { setWidgetSettingsStoreForTests, type WidgetSettingsStore } from '@/lib/widget-settings';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  widget: vi.fn(),
  groups: vi.fn(),
  data: vi.fn(),
}));

vi.mock('@/lib/telegram', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/telegram')>()),
  sendNotificationText: mocks.send,
  sendWidget: mocks.widget,
}));

vi.mock('@/lib/journal', () => ({
  getJournalGroups: mocks.groups,
  getJournalDataByPath: mocks.data,
}));

const ORIGINAL_WIDGETS = process.env.TELEGRAM_WIDGETS;

class MemorySettings implements WidgetSettingsStore {
  async get() { return null; }
  async set() { /* не нужно */ }
}

/** Хранилище с журналом отправленных, как у настоящей базы. */
class Store implements SubscriptionStore {
  snapshots = new Map<string, MarksSnapshot>();
  delivered = new Set<string>();
  claimFails = false;
  constructor(public subscriptions: Subscription[]) {}
  async listByGroup(groupId: string) { return this.subscriptions.filter((item) => item.groupId === groupId); }
  async listByChat(chatId: number) { return this.subscriptions.filter((item) => item.chatId === chatId); }
  async save() { /* не нужно */ }
  async remove() { /* не нужно */ }
  async readSnapshot(groupId: string) { return this.snapshots.get(groupId) ?? null; }
  async writeSnapshot(groupId: string, marks: MarksSnapshot) { this.snapshots.set(groupId, marks); }
  async claimNotification(chatId: number, fingerprint: string) {
    if (this.claimFails) throw new Error('база недоступна');
    const key = `${chatId}|${fingerprint}`;
    if (this.delivered.has(key)) return false;
    this.delivered.add(key);
    return true;
  }
  async releaseNotification(chatId: number, fingerprint: string) {
    this.delivered.delete(`${chatId}|${fingerprint}`);
  }
}

const NAMES = ['Абрамов Пётр Ильич', 'Волкова Мария Ивановна', 'Гусев Артём Олегович', 'Данилова Ксения Сергеевна'];

/** marks[студент] — отметки по датам 1–6 сентября по «Математике». */
function journal(marks: string[][], names = NAMES): JournalData {
  const students: StudentRecord[] = names.map((name, index) => ({
    id: index + 1,
    name,
    overallAverage: 4,
    totalAbsences: { valid: 0, invalid: 0 },
    subjects: [{
      sheetName: 'Математика',
      subjectName: 'Математика',
      teacherName: null,
      average: 4,
      absences: { valid: 0, invalid: 0 },
      grades: (marks[index] ?? []).map((value, day) => ({ column: `C${day}`, monthLabel: 'сен', dayLabel: String(day + 1), label: `${day + 1} сен`, value })),
      lessonTopics: [],
    }],
  }));
  return {
    groupName: 'ИСиП-25/9', source: 'local', sourceDetails: '', updatedAt: '', studentCount: students.length, subjectCount: 1,
    subjects: [{ sheetName: 'Математика', subjectName: 'Математика', teacherName: null }], students, reportCards: [],
  };
}

const subscription: Subscription = { chatId: 42, groupId: 'g1', studentId: 1, studentName: NAMES[0], subjects: [] };
const before = [['5', '4', '', '', '', ''], ['4', '4', '3', '', '', ''], ['5', '5', '', '', '', ''], ['3', '', '', '', '', '']];
const withNewFive = [['5', '4', '5', '', '', ''], ...before.slice(1)];

let store: Store;

beforeEach(() => {
  process.env.TELEGRAM_WIDGETS = 'on';
  setWidgetSettingsStoreForTests(new MemorySettings());
  store = new Store([subscription]);
  store.snapshots.set('g1', buildSnapshot(journal(before)));
  setSubscriptionStoreForTests(store);
  mocks.send.mockReset().mockResolvedValue('sent');
  mocks.widget.mockReset().mockResolvedValue('sent');
});

afterEach(() => {
  setWidgetSettingsStoreForTests(null);
  setSubscriptionStoreForTests(null);
  process.env.TELEGRAM_WIDGETS = ORIGINAL_WIDGETS;
});

const deliveries = () => mocks.widget.mock.calls.length + mocks.send.mock.calls.length;

describe('уведомления не повторяются', () => {
  it('повторяет временный отказ только для чата, которому сообщение не доставлено', async () => {
    store.subscriptions.push({ ...subscription, chatId: 43 });
    mocks.widget.mockResolvedValue('failed');
    mocks.send.mockResolvedValueOnce('sent').mockResolvedValueOnce('retry');
    const data = journal(withNewFive);

    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 1, failed: 1, pending: 1 });
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 1, duplicates: 1, pending: 0 });
    expect(mocks.send.mock.calls.map(([chatId]) => chatId)).toEqual([42, 43, 43]);
    expect((await watchGroup('g1', 'ИСиП-25/9', data)).messages).toBe(0);
  });

  it('если Яндекс отдал старую копию, а потом снова новую, оценку не присылают второй раз', async () => {
    expect((await watchGroup('g1', 'ИСиП-25/9', journal(withNewFive))).messages).toBe(1);
    // Старая копия: пятёрки «нет» — об этом не пишем.
    expect((await watchGroup('g1', 'ИСиП-25/9', journal(before))).messages).toBe(0);
    // Новая копия снова: та же пятёрка уже доставлена.
    const again = await watchGroup('g1', 'ИСиП-25/9', journal(withNewFive));
    expect(again.messages).toBe(0);
    expect(again.duplicates).toBe(1);
    expect(deliveries()).toBe(1);
  });

  it('два одновременных прохода сверяются одним, а не рассылают дважды', async () => {
    mocks.groups.mockResolvedValue([{ id: 'g1', groupName: 'ИСиП-25/9', fileName: 'a.xlsx', filePath: '/a', source: 'local', sourceDetails: '' }]);
    let release: () => void = () => undefined;
    mocks.data.mockImplementation(() => new Promise((resolve) => { release = () => resolve(journal(withNewFive)); }));

    const first = runGradeWatch();
    const second = runGradeWatch();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(mocks.data).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([first, second]);

    expect(deliveries()).toBe(1);
    expect(lastGradeWatchRun()?.results[0]).toMatchObject({ groupId: 'g1', messages: 1 });
  });

  it('показывает пропущенную группу и продолжает сверку остальных', async () => {
    mocks.groups.mockResolvedValue([
      { id: 'missing', groupName: 'Нет файла', filePath: '/b' },
      { id: 'g1', groupName: 'ИСиП-25/9', filePath: '/a' },
    ]);
    mocks.data.mockRejectedValueOnce(new Error('недоступен')).mockResolvedValueOnce(journal(withNewFive));
    await runGradeWatch();
    expect(lastGradeWatchRun()?.skipped).toEqual(['Нет файла']);
    expect(lastGradeWatchRun()?.results[0]).toMatchObject({ groupId: 'g1', messages: 1 });
  });

  it('вставленная строка сдвигает всех — это перестройка, а не новые оценки', async () => {
    // Снимок с отпечатком списка студентов, как после любого прохода.
    store.snapshots.clear();
    await watchGroup('g1', 'ИСиП-25/9', journal(before));
    const shifted = journal([['4', '5', '', '', '', ''], ...before], ['Новиков Олег Петрович', ...NAMES]);

    const result = await watchGroup('g1', 'ИСиП-25/9', shifted);

    expect(result.restructured).toBe(true);
    expect(deliveries()).toBe(0);
    const newcomer = ['4', '5', '5', '', '', ''];
    const other = journal([newcomer, ...before], ['Новиков Олег Петрович', ...NAMES]);
    expect((await watchGroup('g1', 'ИСиП-25/9', other)).messages).toBe(0);
    const next = journal([newcomer, ...withNewFive], ['Новиков Олег Петрович', ...NAMES]);
    expect((await watchGroup('g1', 'ИСиП-25/9', next)).messages).toBe(1);
  });

  it('поправленная дата занятия не превращает отметку в новую', async () => {
    const changes: JournalChange[] = [
      { studentId: 1, studentName: NAMES[0], subject: 'Математика', columnLabel: '2 сен', before: '4', after: '' },
      { studentId: 1, studentName: NAMES[0], subject: 'Математика', columnLabel: '3 сен', before: '', after: '4' },
      { studentId: 1, studentName: NAMES[0], subject: 'Математика', columnLabel: '4 сен', before: '', after: '5' },
    ];
    expect([...movedMarks(changes)].map((change) => change.columnLabel)).toEqual(['2 сен', '3 сен']);

    const relabelled = [['5', '', '4', '', '', ''], ...before.slice(1)];
    const result = await watchGroup('g1', 'ИСиП-25/9', journal(relabelled));
    expect(result.moved).toBe(1);
    expect(deliveries()).toBe(0);
  });

  it('обычное добавление оценок перестройкой не считается, а сдвиг столбцов — считается', () => {
    const previous = buildSnapshot(journal(before));
    const fresh: JournalChange[] = Array.from({ length: 40 }, (_, index) => ({
      studentId: 1, studentName: NAMES[0], subject: 'Математика', columnLabel: `${index + 7} сен`, before: '', after: '5',
    }));
    expect(looksRestructured(previous, fresh)).toBe(false);

    const big: MarksSnapshot = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [JSON.stringify([1, 'Математика', `${index}`]), '5']));
    const shiftedDates: JournalChange[] = Array.from({ length: 30 }, (_, index) => ({
      studentId: 1, studentName: NAMES[0], subject: 'Математика', columnLabel: `${index}`, before: '5', after: '4',
    }));
    expect(looksRestructured(big, shiftedDates)).toBe(true);
  });

  it('старый снимок без отпечатка списка получает его без рассылки', async () => {
    expect((await watchGroup('g1', 'ИСиП-25/9', journal(before))).messages).toBe(0);
    expect(store.snapshots.get('g1')?.__roster__).toBeTruthy();
  });

  it('не считает тайм-аут доставкой и не отправляет возможный дубль', async () => {
    mocks.widget.mockResolvedValue('unknown');
    const data = journal(withNewFive);
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 0, uncertain: 1 });
    expect((await watchGroup('g1', 'ИСиП-25/9', data)).messages).toBe(0);
    expect(mocks.widget).toHaveBeenCalledTimes(1);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('ждёт восстановления базы и сверяет отправленные перед повтором', async () => {
    store.claimFails = true;
    const run = () => watchGroup('g1', 'ИСиП-25/9', journal(withNewFive));
    expect(await run()).toMatchObject({ messages: 0, pending: 1, duplicates: 0 });
    expect(deliveries()).toBe(0);
    store.claimFails = false;
    expect((await run()).messages).toBe(1);
    expect((await run()).messages).toBe(0);
    expect(deliveries()).toBe(1);
  });

  it('после долгого простоя запоминает всё молча и присылает только следующую оценку', async () => {
    const read = vi.fn().mockResolvedValueOnce('stale').mockImplementation(() => store.readSnapshot('g1'));
    Object.assign(store, { readForWatch: read });
    const data = journal([['5', '4', '4', '5', 'н', 'н/о'], ...before.slice(1)]);
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ baseline: true, messages: 0 });
    expect(deliveries()).toBe(0);
    data.students[0].subjects[0].grades[2].value = '5';
    expect((await watchGroup('g1', 'ИСиП-25/9', data)).messages).toBe(1);
    expect(deliveries()).toBe(1);
  });

  it('не сообщает об отработке и новом пропуске при переносе одной «н»', async () => {
    store.snapshots.set('g1', buildSnapshot(journal([['н', '4', ''], ...before.slice(1)])));
    const moved = journal([['', '4', 'Н'], ...before.slice(1)]);
    expect(await watchGroup('g1', 'ИСиП-25/9', moved)).toMatchObject({ moved: 1, messages: 0 });
    expect(deliveries()).toBe(0);
  });

  it('пропускает служебные пометки и разницу в написании пропуска', async () => {
    store.snapshots.set('g1', buildSnapshot(journal([['ну', 'эн'], ...before.slice(1)])));
    const notes = journal([['Н/У', 'э/н', 'н/о', 'н/у/о', '\\2', 'оп'], ...before.slice(1)]);
    expect((await watchGroup('g1', 'ИСиП-25/9', notes)).messages).toBe(0);
    expect(deliveries()).toBe(0);
  });

  it('отправляет серию одним сообщением и исключает уже полученное при повторной сверке', async () => {
    const data = journal([['5', '4', '4', '5', 'н', 'н/о'], ...before.slice(1)]);
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 1, pending: 0 });
    const text = mocks.send.mock.calls[0][1] as string;
    expect(text).toContain('3 сен');
    expect(text).toContain('4 сен');
    expect(text).toContain('5 сен');
    expect(text).not.toContain('н/о');
    expect(store.delivered.size).toBe(3);
    store.snapshots.set('g1', buildSnapshot(journal(before)));
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 0, duplicates: 3 });
    expect(deliveries()).toBe(1);
  });

  it('после временного отказа сводка повторяется только для нужного чата', async () => {
    store.subscriptions.push({ ...subscription, chatId: 43 });
    const data = journal([['5', '4', '4', '5', 'н'], ...before.slice(1)]);
    mocks.send.mockResolvedValueOnce('sent').mockResolvedValueOnce('retry');
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 1, pending: 3 });
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 1, pending: 0 });
    expect(mocks.send.mock.calls.map(([id]) => id)).toEqual([42, 43, 43]);
  });

  it('ограничивает лавину сотен оценок одним сообщением и экранирует текст Excel', async () => {
    const data = journal([['5', '4', ...Array<string>(250).fill('5')], ...before.slice(1)]);
    const run = () => watchGroup('g1', 'А & Б <1>', data);
    expect(await run()).toMatchObject({ messages: 1, pending: 0 });
    expect(await run()).toMatchObject({ messages: 0, pending: 0 });
    expect(deliveries()).toBe(1);
    const text = mocks.send.mock.calls[0][1] as string;
    expect(text).toContain('А &amp; Б &lt;1&gt;');
    expect(text).toContain('Ещё изменений');
    expect(text.length).toBeLessThan(4096);
  });

  it('различает две одинаковые оценки в один день и не теряет первую при повторе', async () => {
    const data = journal([['5', '4', '5', '5'], ...before.slice(1)]);
    const grades = data.students[0].subjects[0].grades;
    grades[3].label = grades[2].label;
    grades[3].occurrence = 2;
    mocks.send.mockResolvedValueOnce('retry');
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 0, pending: 2 });
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 1, pending: 0 });
    expect(store.delivered.size).toBe(2);
    expect(mocks.send.mock.calls[1][1]).toContain('3 сен · №2');
    grades[2].value = '4';
    expect(await watchGroup('g1', 'ИСиП-25/9', data)).toMatchObject({ messages: 1, changes: 1 });
  });
});
