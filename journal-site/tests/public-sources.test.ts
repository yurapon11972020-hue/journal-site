import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';

import {
  canCheckJournalGrades,
  getPublicMetaProblems,
  getPublicSourcesInfo,
  listJournalFiles,
  loadJournalFile,
  startJournalCache,
} from '@/lib/yandex-disk';

const FILE_A = 'https://disk.yandex.ru/i/aaaaaaaaaaaaaa';
const FILE_B = 'https://disk.yandex.ru/i/bbbbbbbbbbbbbb';
const FOLDER = 'https://disk.yandex.ru/d/ffffffffffffff';
const ISIP_R_24_1_NEW = 'https://disk.yandex.ru/d/AHWThZMsG2LgWw';
const ISIP_R_24_1_OLD = 'https://disk.yandex.ru/i/jr0lr00cUQp0FQ';
const PD_24_1 = 'https://disk.yandex.ru/i/pTtJyYNVAxv_9w';
const PD_24_2 = 'https://disk.yandex.ru/i/DqRcoPsqQh233g';
const PD_25_1_OLD = 'https://disk.yandex.ru/i/NIRLGEBZ9kcE8g';
const PD_25_1_NEW = 'https://disk.yandex.ru/d/x041abF0003swg';
/** Ссылка, по которой Яндекс отвечает «не найдено»: файл удалили или ссылку пересоздали. */
const GONE = 'https://disk.yandex.ru/i/gonegonegone01';
const ORIGINAL_GROUP_URLS = [
  'https://disk.yandex.ru/i/jr0lr00cUQp0FQ',
  'https://disk.yandex.ru/i/QZZ5ghsJ_w7xAg',
  'https://disk.yandex.ru/i/ezTOIqg1oAictA',
  'https://disk.yandex.ru/i/n2Ldf1ar5jbjJg',
  'https://disk.yandex.ru/i/WtnnnWnxsUUoZw',
  'https://disk.yandex.ru/i/kORWvg2JaCqGQw',
  'https://disk.yandex.ru/i/mzbfhA6hE_MWSA',
  PD_25_1_OLD,
];

const fileNames: Record<string, string> = {
  [FILE_A]: 'ИСиП-25-9.xlsx',
  [FILE_B]: 'ИСиП-24-9.xlsx',
  [PD_24_1]: 'ПД-24-1.xlsx',
  [PD_24_2]: 'ПД-24-2.xlsx',
  [PD_25_1_NEW]: 'ПД-25-1.xlsx',
  [ISIP_R_24_1_NEW]: 'ИСиП(Р)-24-1 (версия от 14.10.2026 08:28:32).xlsx',
  ...Object.fromEntries(ORIGINAL_GROUP_URLS.map((url, index) => [url, `Группа-${index + 1}.xlsx`])),
};

const folderTree: Record<string, unknown> = {
  '': {
    name: 'Журналы',
    type: 'dir',
    _embedded: {
      items: [
        { name: 'ПКС-24-9.xlsx', path: '/ПКС-24-9.xlsx', type: 'file' },
        { name: 'ИСиП-25-9.xlsx', path: '/ИСиП-25-9.xlsx', type: 'file' },
        { name: '~$черновик.xlsx', path: '/~$черновик.xlsx', type: 'file' },
        { name: 'заметки.txt', path: '/заметки.txt', type: 'file' },
        { name: 'Архив', path: '/Архив', type: 'dir' },
      ],
    },
  },
  '/Архив': {
    name: 'Архив',
    type: 'dir',
    _embedded: { items: [{ name: 'ИСиП-22-9.xlsx', path: '/Архив/ИСиП-22-9.xlsx', type: 'file' }] },
  },
};

let cacheRoot = '';
let downloads = 0;
let listCalls = 0;
/** Сколько ближайших попыток скачивания должны провалиться. */
let downloadFailures = 0;
/** Яндекс не отвечает на запрос метаданных, но файл отдаёт. */
let metaIsDown = false;
/** То же, но только для этих ссылок. */
const metaDownFor = new Set<string>();
/** В каком порядке скачивались файлы: публичные ключи ссылок. */
let downloadOrder: string[] = [];
let downloadReturnsLoginPage = false;
let apiIsDown = false;

/** Настоящая книга Excel с меткой в A1 — по ней тест узнаёт, откуда файл. */
function workbookFor(marker: string): Buffer {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[marker]]), 'Лист1');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function markerOf(buffer: Buffer): string {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  return String((sheet.A1 as { v?: unknown } | undefined)?.v ?? '');
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const fakeFetch = vi.fn(async (input: string | URL | Request) => {
  const target = new URL(String(input));
  const key = target.searchParams.get('public_key') ?? '';
  const innerPath = target.searchParams.get('path') ?? '';

  if (apiIsDown) {
    return json({ description: 'Resource not found.' }, 404);
  }

  if (target.pathname === '/v1/disk/public/resources') {
    listCalls += 1;
    if (metaIsDown || metaDownFor.has(key)) {
      return json({ description: 'Service Unavailable' }, 503);
    }
    if (key === FOLDER) {
      const node = folderTree[innerPath];
      return node ? json(node) : json({ name: path.posix.basename(innerPath), type: 'file' });
    }
    return fileNames[key] ? json({ name: fileNames[key], type: 'file' }) : json({ description: 'Not found' }, 404);
  }

  if (target.pathname === '/v1/disk/public/resources/download') {
    if (key === GONE && !fileNames[key]) return json({ description: 'Not found' }, 404);
    return json({ href: `https://dl.test/f?k=${encodeURIComponent(key)}&p=${encodeURIComponent(innerPath)}` });
  }

  if (target.hostname === 'dl.test') {
    if (downloadFailures > 0) {
      downloadFailures -= 1;
      return new Response('nope', { status: 503, statusText: 'Service Unavailable' });
    }
    if (downloadReturnsLoginPage) {
      // Яндекс отвечает 200, но отдаёт HTML вместо файла: доступ закрыли.
      return new Response('<!DOCTYPE html><html><body>Вход</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    downloads += 1;
    downloadOrder.push(target.searchParams.get('k') ?? '');
    const workbook = workbookFor(`${target.searchParams.get('k')}::${target.searchParams.get('p')}`);
    const name = fileNames[target.searchParams.get('k') ?? ''] ?? 'journal.xlsx';

    // Яндекс присылает имя файла вместе со скачиванием, кириллицу —
    // в процентной кодировке через filename*.
    return new Response(new Uint8Array(workbook), {
      headers: { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` },
    });
  }

  throw new Error(`Неожиданный запрос в тесте: ${input}`);
});

/**
 * Помечает скачанную копию устаревшей, чтобы следующий запрос скачал файл заново.
 * Через маленький JOURNAL_CACHE_INTERVAL_MINUTES это делать нельзя: тогда
 * фоновый цикл обновления срабатывает каждые несколько миллисекунд и гонится с тестом.
 */
async function expireCachedCopy(): Promise<void> {
  const dirs = (await fs.readdir(cacheRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());

  for (const dir of dirs) {
    const metaPath = path.join(cacheRoot, dir.name, 'latest.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as {
      downloadedAt: string;
      versions: Array<{ downloadedAt: string }>;
    };

    meta.downloadedAt = new Date(0).toISOString();
    meta.versions = meta.versions.map((version) => ({ ...version, downloadedAt: new Date(0).toISOString() }));
    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  }
}

function resetRuntime(): void {
  const runtime = globalThis.__journalPublicCacheRuntime;
  if (runtime?.interval) {
    clearInterval(runtime.interval);
  }
  globalThis.__journalPublicCacheRuntime = undefined;
}

beforeEach(async () => {
  vi.stubGlobal('fetch', fakeFetch);
  cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-test-'));
  downloads = 0;
  listCalls = 0;
  downloadFailures = 0;
  metaIsDown = false;
  metaDownFor.clear();
  downloadOrder = [];
  downloadReturnsLoginPage = false;
  apiIsDown = false;
  delete fileNames[GONE];
  // Причины сбоев копятся на globalThis и переживают тест — начинаем с чистого листа.
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('journal.yandex.metaProblems')];
  resetRuntime();

  process.env.JOURNAL_SOURCE = 'yandex-public-cache';
  process.env.JOURNAL_CACHE_DIR = cacheRoot;
  process.env.JOURNAL_CACHE_INTERVAL_MINUTES = '30';
  process.env.JOURNAL_CACHE_MAX_FILES = '2';
  process.env.JOURNAL_REFRESH_FROM_HOUR = '0';
  process.env.JOURNAL_REFRESH_TO_HOUR = '24';
  delete process.env.YANDEX_DISK_PUBLIC_URLS;
  delete process.env.YANDEX_DISK_PUBLIC_URL;
  delete process.env.YANDEX_DISK_PUBLIC_PATH;
});

afterEach(async () => {
  resetRuntime();
  vi.unstubAllGlobals();
  await fs.rm(cacheRoot, { recursive: true, force: true });
});

afterAll(() => {
  delete process.env.JOURNAL_SOURCE;
});

describe('список групп из публичных ссылок', () => {
  it('новая ссылка заменяет старую, сохраняя имя, ID и подписки группы', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = ISIP_R_24_1_OLD;

    const groups = await listJournalFiles();
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      id: 'X0p3qpi4K5zZhKZU',
      groupName: 'ИСиП(Р)-24/1',
      fileName: fileNames[ISIP_R_24_1_NEW],
    });
    const file = await loadJournalFile(groups[0].filePath);
    expect(file.groupNameOverride).toBe('ИСиП(Р)-24/1');
    expect(fakeFetch.mock.calls.some(([input]) => String(input).includes(encodeURIComponent(ISIP_R_24_1_NEW)))).toBe(true);

    process.env.YANDEX_DISK_PUBLIC_URLS = `${ISIP_R_24_1_NEW},${ISIP_R_24_1_OLD}`;
    expect(getPublicSourcesInfo().linkCount).toBe(1);
    expect((await listJournalFiles())[0].id).toBe('X0p3qpi4K5zZhKZU');
  });

  it('открывает ПД-25/1 по прежнему ID, пока в Render указана сломанная ссылка', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = PD_25_1_OLD;
    metaDownFor.add(PD_25_1_OLD);

    const groups = await listJournalFiles();
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      id: 'AUdmADooLxxqFu79',
      groupName: 'ПД-25/1',
      fileName: 'ПД-25-1.xlsx',
    });
    const workbook = await loadJournalFile(groups[0].filePath);
    expect(markerOf(workbook.buffer)).toBe(`${PD_25_1_NEW}::`);

    process.env.YANDEX_DISK_PUBLIC_URLS = `${PD_25_1_NEW},${PD_25_1_OLD}`;
    expect(getPublicSourcesInfo().linkCount).toBe(1);
    expect((await listJournalFiles())[0].id).toBe('AUdmADooLxxqFu79');
  });

  it('одна ссылка даёт одну группу', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FILE_A;

    const groups = await listJournalFiles();

    expect(groups).toHaveLength(1);
    expect(groups[0].groupName).toBe('ИСиП-25/9');
  });

  it('несколько ссылок дают несколько групп, названия можно задать вручную', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = `Новый год = ${FILE_A}\nПрошлый год = ${FILE_B}`;

    const groups = await listJournalFiles();

    expect(groups.map((group) => group.groupName)).toEqual(['Новый год', 'Прошлый год']);
    expect(new Set(groups.map((group) => group.id)).size).toBe(2);
  });

  it('пропускает старую недоступную ссылку ПД-24/2 из настроек Render', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = [
      FILE_A,
      PD_24_1,
      FILE_B,
      PD_24_2,
    ].join(',');

    const callsBefore = fakeFetch.mock.calls.length;
    expect(getPublicSourcesInfo().linkCount).toBe(3);
    const groups = await listJournalFiles();
    expect(groups.map((group) => group.groupName)).toEqual(['ИСиП-24/9', 'ИСиП-25/9', 'ПД-24/1']);
    expect(fakeFetch.mock.calls.slice(callsBefore).some(([input]) =>
      String(input).includes(encodeURIComponent(PD_24_2)),
    )).toBe(false);
  });

  it('добавляет ПД-24/1 к восьми исходным ссылкам без дублей', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = ORIGINAL_GROUP_URLS.join(',');

    expect(getPublicSourcesInfo().linkCount).toBe(9);
    const groups = await listJournalFiles();
    expect(groups).toHaveLength(9);
    expect(groups.map((group) => group.groupName)).toContain('ПД-24/1');

    process.env.YANDEX_DISK_PUBLIC_URLS = [...ORIGINAL_GROUP_URLS, PD_24_1, PD_24_2].join(',');
    expect(getPublicSourcesInfo().linkCount).toBe(9);
  });

  // Ровно та ошибка, что случилась на боевом сервере: список вписали в старую переменную.
  it('список ссылок работает и в старой переменной YANDEX_DISK_PUBLIC_URL', async () => {
    process.env.YANDEX_DISK_PUBLIC_URL = `${FILE_A},${FILE_B}`;

    expect(getPublicSourcesInfo()).toEqual({ variable: 'YANDEX_DISK_PUBLIC_URL', linkCount: 2 });
    await expect(listJournalFiles()).resolves.toHaveLength(2);
  });

  it('ссылка на папку разворачивается во все Excel внутри, включая вложенные', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FOLDER;

    const groups = await listJournalFiles();

    // Временный файл ~$ и текстовый файл не попадают, сортировка по названию.
    expect(groups.map((group) => group.groupName)).toEqual(['ИСиП-22/9', 'ИСиП-25/9', 'ПКС-24/9']);
  });

  it('папку и отдельную ссылку можно смешивать', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = `${FOLDER}, Прошлый год = ${FILE_B}`;

    const groups = await listJournalFiles();

    expect(groups.map((group) => group.groupName)).toEqual(['ИСиП-22/9', 'ИСиП-25/9', 'ПКС-24/9', 'Прошлый год']);
  });

  it('список групп берётся из кэша, пока не истёк интервал', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FILE_A;

    await listJournalFiles();
    const callsAfterFirst = listCalls;
    await listJournalFiles();

    expect(listCalls).toBe(callsAfterFirst);
  });

  it('без ссылок объясняет, что задать', async () => {
    await expect(listJournalFiles()).rejects.toThrow(/YANDEX_DISK_PUBLIC_URLS/);
  });
});

describe('загрузка журнала группы', () => {
  it('каждая группа качает свой файл', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = `${FILE_A},${FILE_B}`;

    // Группы отсортированы по названию, а не по порядку ссылок в переменной.
    const groups = await listJournalFiles();
    const byName = new Map(groups.map((group) => [group.groupName, group]));

    const newYear = await loadJournalFile(byName.get('ИСиП-25/9')!.filePath);
    const lastYear = await loadJournalFile(byName.get('ИСиП-24/9')!.filePath);

    expect(markerOf(newYear.buffer)).toContain(FILE_A);
    expect(markerOf(lastYear.buffer)).toContain(FILE_B);
    expect(newYear.sourceDetails).not.toBe(lastYear.sourceDetails);
  });

  it('внутри интервала файл берётся из кэша, а не качается заново', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FILE_A;

    const groups = await listJournalFiles();
    await loadJournalFile(groups[0].filePath);
    const afterFirst = downloads;
    await loadJournalFile(groups[0].filePath);

    expect(downloads).toBe(afterFirst);
  });

  it('старые ссылки на группу продолжают открываться', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FILE_A;

    const legacy = await loadJournalFile('__yandex_public_cache__');
    const empty = await loadJournalFile();

    expect(markerOf(legacy.buffer)).toContain(FILE_A);
    expect(markerOf(empty.buffer)).toContain(FILE_A);
  });

  it('при сбое скачивания отдаёт последнюю удачную копию', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FILE_A;

    const groups = await listJournalFiles();
    await loadJournalFile(groups[0].filePath);

    await expireCachedCopy();
    // Валим все попытки, включая повторные: иначе проверялся бы повтор,
    // а не запасная копия.
    downloadFailures = 99;

    const stale = await loadJournalFile(groups[0].filePath);
    expect(markerOf(stale.buffer)).toContain(FILE_A);
    expect(canCheckJournalGrades(groups[0].filePath)).toBe(false);
    downloadFailures = 0;
    await startJournalCache();
    expect(canCheckJournalGrades(groups[0].filePath)).toBe(true);
  });

  it('разовая осечка сети не оставляет группу без журнала', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FILE_A;

    // Первая попытка проваливается, как на Render в первые секунды
    // после запуска. Прошлой копии ещё нет — спасает только повтор.
    downloadFailures = 1;

    const groups = await listJournalFiles();
    const file = await loadJournalFile(groups[0].filePath);

    expect(markerOf(file.buffer)).toContain(FILE_A);
    expect(downloads).toBe(1);
  });

  it('без ответа на метаданные имя берётся из скачанного файла', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FILE_A;
    metaIsDown = true;

    // Пока файл не скачан, известен только хвост ссылки.
    const before = await listJournalFiles();
    expect(before[0].fileName).toBe('aaaaaaaaaaaaaa.xlsx');

    await loadJournalFile(before[0].filePath);

    // Скачивание принесло настоящее имя в заголовке ответа.
    const after = await listJournalFiles();
    expect(after[0].fileName).toBe('ИСиП-25-9.xlsx');
    expect(after[0].groupName).toBe('ИСиП-25/9');
  });

  it('ошибка только при запросе имени ещё не убирает группу из списка', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = `${FILE_A},${GONE}`;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const groups = await listJournalFiles();

    // Файл могут вернуть по той же ссылке, поэтому группа не пропадает:
    // пока имя неизвестно, она называется хвостом ссылки.
    expect(groups.map((group) => group.groupName)).toEqual(['ИСиП-25/9', 'gonegonegone01']);
    // А причина видна в /api/groups.
    const problem = getPublicMetaProblems().find((item) => item.link.includes(GONE));
    expect(problem?.reason).toMatch(/не нашёл файл/i);
  });

  it('после 404 скачивания скрывает пустую кнопку до восстановления Excel по той же ссылке', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = `${FILE_A},${GONE}`;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await startJournalCache();
    expect((await listJournalFiles()).map((group) => group.groupName)).toEqual(['ИСиП-25/9']);
    expect(getPublicMetaProblems().some((item) => item.link.includes(GONE))).toBe(true);
    fileNames[GONE] = 'ПД-24-2.xlsx';
    await startJournalCache();
    expect((await listJournalFiles()).map((group) => group.groupName)).toEqual(['ИСиП-25/9', 'ПД-24/2']);
    expect(getPublicMetaProblems().some((item) => item.link.includes(GONE))).toBe(false);
  });

  it('когда файл по ссылке снова находится, группа получает настоящее имя', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = `${FILE_A},${GONE}`;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await listJournalFiles()).toHaveLength(2);

    fileNames[GONE] = 'ПД-24-2.xlsx';
    // Список групп пересобирается после интервала; здесь — сразу, без кэша.
    await fs.rm(path.join(cacheRoot, 'groups.json'), { force: true });
    resetRuntime();

    const groups = await listJournalFiles();
    expect(groups.map((group) => group.groupName)).toEqual(['ИСиП-25/9', 'ПД-24/2']);
    expect(getPublicMetaProblems().some((item) => item.link.includes(GONE))).toBe(false);
  });

  it('группу с хвостом ссылки вместо имени скачивает первой', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = `${FILE_A},${FILE_B}`;
    metaDownFor.add(FILE_B);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await startJournalCache();

    // Настоящее имя приходит вместе с файлом, поэтому безымянная группа идёт первой.
    expect(downloadOrder).toEqual([FILE_B, FILE_A]);
    const groups = await listJournalFiles();
    expect(groups.map((group) => group.groupName).sort()).toEqual(['ИСиП-24/9', 'ИСиП-25/9']);
  });

  it('страница входа вместо журнала не затирает рабочую копию', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FILE_A;

    const groups = await listJournalFiles();
    const good = await loadJournalFile(groups[0].filePath);
    expect(markerOf(good.buffer)).toContain(FILE_A);

    await expireCachedCopy();
    downloadReturnsLoginPage = true;

    const still = await loadJournalFile(groups[0].filePath);
    expect(markerOf(still.buffer)).toContain(FILE_A);
    expect(still.buffer.subarray(0, 2).toString()).toBe('PK');
  });

  it('хранит не больше JOURNAL_CACHE_MAX_FILES копий на группу', async () => {
    process.env.YANDEX_DISK_PUBLIC_URLS = FILE_A;

    const groups = await listJournalFiles();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await loadJournalFile(groups[0].filePath);
      await expireCachedCopy();
    }

    const dirs = (await fs.readdir(cacheRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    expect(dirs).toHaveLength(1);

    const files = (await fs.readdir(path.join(cacheRoot, dirs[0].name))).filter((name) => name.endsWith('.xlsx'));
    expect(files.length).toBeLessThanOrEqual(2);
  });

  it('в ошибке видно ссылку и переменную, из которой она взята', async () => {
    process.env.YANDEX_DISK_PUBLIC_URL = FILE_A;
    const groups = await listJournalFiles();

    apiIsDown = true;
    resetRuntime();
    await fs.rm(cacheRoot, { recursive: true, force: true });

    await expect(loadJournalFile(groups[0].filePath)).rejects.toThrow(
      new RegExp(`404.*${FILE_A}.*YANDEX_DISK_PUBLIC_URL`, 's'),
    );
  });
});
