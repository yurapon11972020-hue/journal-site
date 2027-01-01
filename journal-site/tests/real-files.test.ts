import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';

import { buildSnapshot } from '@/lib/grade-watch';
import { parseJournalWorkbook } from '@/lib/parseJournal';

/**
 * Проверка на настоящих журналах.
 *
 * Файлы лежат в .test-data и в репозиторий не попадают — там живые
 * фамилии студентов. Если папки нет, проверка пропускается.
 */
const dir = '.test-data';
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.xlsx')) : [];

function normalized(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function nameKey(value: unknown): string {
  return normalized(value).toLowerCase().replace(/ё/g, 'е');
}

function parse(file: string) {
  const buffer = fs.readFileSync(path.join(dir, file));
  return parseJournalWorkbook(buffer, {
    buffer,
    source: 'local',
    sourceDetails: path.join(dir, file),
    fileName: file,
  });
}

describe.skipIf(files.length === 0)('настоящие журналы', () => {
  it.each(files)('%s: предмет называется так же, как в журнале', (file) => {
    const workbook = XLSX.read(fs.readFileSync(path.join(dir, file)));
    const data = parse(file);

    expect(data.subjects.length).toBeGreaterThan(0);

    for (const subject of data.subjects) {
      const sheet = workbook.Sheets[subject.sheetName];
      const header = String(sheet?.C1?.w ?? sheet?.C1?.v ?? '').trim();

      // Либо подпись из шапки листа, либо имя самой вкладки, если шапка
      // не заполнена. Ничего третьего сайт придумывать не должен.
      expect([header, subject.sheetName]).toContain(subject.subjectName);
    }
  });

  it.each(files)('%s: каждая показанная отметка есть в своей ячейке Excel', (file) => {
    const workbook = XLSX.read(fs.readFileSync(path.join(dir, file)));
    const data = parse(file);
    expect(data.groupName).toBeTruthy();
    expect(data.studentCount).toBeGreaterThan(0);

    // Три настоящих «н/о» в разные дни допустимы. Объединение ячеек не должно
    // создавать ни одной лишней записи, даже если она появилась только дважды.
    const mismatches: string[] = [];
    let checked = 0;
    for (const [index, meta] of data.subjects.entries()) {
      const sheet = workbook.Sheets[meta.sheetName];
      const last = XLSX.utils.decode_range(sheet['!ref']!).e.r + 1;
      const rows = new Map<string, number>();
      for (let row = 1; row <= last; row++) {
        const name = nameKey(sheet[`B${row}`]?.v);
        if (name && !rows.has(name)) rows.set(name, row);
      }
      for (const student of data.students) {
        const row = rows.get(nameKey(student.name));
        const seen = new Set<string>();
        for (const grade of student.subjects[index].grades) {
          const address = `${grade.column}${row}`;
          const cell = sheet[address];
          if (seen.has(address) || normalized(cell?.w || cell?.v) !== grade.value) {
            // Адреса достаточно для диагностики, имена и отметки в лог не пишем.
            mismatches.push(`лист ${index + 1}, ${address}`);
          }
          seen.add(address);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(mismatches).toEqual([]);
    expect(Object.keys(buildSnapshot(data))).toHaveLength(checked);
  });
});
