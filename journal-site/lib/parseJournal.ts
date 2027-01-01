import * as XLSX from 'xlsx';

import { filenameToGroupName } from '@/lib/group-files';
import { formatGroupName, looksLikeGroupName, pickGroupName } from '@/lib/group-name';
import { classifyMarkValue } from '@/lib/mark-classifier';
import type {
  AbsenceSummary,
  GradeEntry,
  JournalData,
  JournalFileResult,
  LessonTopic,
  ReportCard,
  ReportCardRow,
  StudentRecord,
  SubjectMeta,
  SubjectSummary,
} from '@/lib/types';

const EXCLUDED_SHEETS = new Set(['Табели', 'Н-ки']);
const GENERIC_HEADER_WORDS = ['месяц', 'число', 'дата', 'темы', 'тема', 'группа', 'здоровья'];

interface RosterInfo {
  groupName: string | null;
  students: string[];
}

interface SheetLessonColumn {
  index: number;
  column: string;
  monthLabel: string | null;
  dayLabel: string | null;
  label: string;
  occurrence?: number;
}


/**
 * Один и тот же предмет в табеле и на своём листе называется по-разному:
 * на листе преподаватель пишет короткое рабочее название, в табеле стоит
 * полное из учебного плана. Справочник нужен, только чтобы понять, что это
 * один предмет, и не показать его в табеле дважды.
 *
 * Названия при показе не подменяются: на сайте должно быть написано ровно
 * то же, что в журнале, — иначе студент не находит свой предмет.
 */
const SUBJECT_ALIASES: Record<string, string> = {
  'разработка кода ис': 'разработка программных модулей',
  'тестирование информационных систем': 'обеспечение качества функционирования компьютерных систем',
};

function normalizeSubjectKey(value: unknown): string {
  const normalized = normalizeName(value);
  return SUBJECT_ALIASES[normalized] ?? normalized;
}

function roundTo(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function isNil(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

function normalizeSpaces(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }

  return String(value).replace(/\s+/g, ' ').trim();
}

function normalizeText(value: unknown): string {
  if (isNil(value)) {
    return '';
  }

  if (value instanceof Date) {
    const day = String(value.getDate()).padStart(2, '0');
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const year = value.getFullYear();
    return `${day}.${month}.${year}`;
  }

  return normalizeSpaces(String(value));
}

function normalizeName(value: unknown): string {
  return normalizeSpaces(value).toLowerCase().replace(/ё/g, 'е');
}

function isStudentNumber(value: unknown): boolean {
  return /^\d+\.?$/.test(normalizeText(value));
}

function getCellAddress(row: number, col: number): string {
  return XLSX.utils.encode_cell({ r: row - 1, c: col - 1 });
}

function getDirectCell(sheet: XLSX.WorkSheet, row: number, col: number): XLSX.CellObject | undefined {
  return sheet[getCellAddress(row, col)];
}

function getMergedOriginCell(sheet: XLSX.WorkSheet, row: number, col: number): XLSX.CellObject | undefined {
  const merges = sheet['!merges'];
  if (!merges?.length) {
    return undefined;
  }

  const target = { r: row - 1, c: col - 1 };

  for (const merge of merges) {
    const insideMerge =
      target.r >= merge.s.r &&
      target.r <= merge.e.r &&
      target.c >= merge.s.c &&
      target.c <= merge.e.c;

    if (!insideMerge) {
      continue;
    }

    return getDirectCell(sheet, merge.s.r + 1, merge.s.c + 1);
  }

  return undefined;
}

function getCell(sheet: XLSX.WorkSheet, row: number, col: number): XLSX.CellObject | undefined {
  return getDirectCell(sheet, row, col) ?? getMergedOriginCell(sheet, row, col);
}

function getCellValue(sheet: XLSX.WorkSheet, row: number, col: number): unknown {
  const cell = getCell(sheet, row, col);
  return cell?.v ?? null;
}

/**
 * Чтение клетки без «растекания» объединений.
 *
 * В объединённой области значение лежит только в левой верхней клетке,
 * остальные пусты. Для шапки растекание полезно: «Сентябрь» объединён
 * на весь месяц, и каждому столбцу нужен этот месяц. А вот в теле таблицы
 * оно врёт: широкая объединённая строка (итоговый блок «ПЛАН/ФАКТ»,
 * подпись с учебным годом) повторяла бы своё значение в каждом столбце
 * студента — отсюда брались ряды вида «26/27-Д26/27-Д26/27-Д…».
 * Оценки, фамилии и номера всегда живут в своей собственной клетке,
 * поэтому читаются только напрямую.
 */
function getOwnCellValue(sheet: XLSX.WorkSheet, row: number, col: number): unknown {
  const cell = getDirectCell(sheet, row, col);
  return cell?.v ?? null;
}

/**
 * Объединение, которое начинается ровно в этой клетке.
 *
 * Нужно, чтобы нарисовать на сайте такую же широкую клетку, как в Excel:
 * преподаватель объединяет несколько дат и пишет поверх них одну пометку.
 */
function getMergeStartingAt(sheet: XLSX.WorkSheet, row: number, col: number): XLSX.Range | undefined {
  return sheet['!merges']?.find((merge) => merge.s.r === row - 1 && merge.s.c === col - 1);
}

function getOwnCellText(sheet: XLSX.WorkSheet, row: number, col: number): string {
  const cell = getDirectCell(sheet, row, col);

  if (!cell) {
    return '';
  }

  return cell.w ? normalizeText(cell.w) : normalizeText(cell.v);
}

function getCellText(sheet: XLSX.WorkSheet, row: number, col: number): string {
  const cell = getCell(sheet, row, col);

  if (!cell) {
    return '';
  }

  if (cell.w) {
    return normalizeText(cell.w);
  }

  return normalizeText(cell.v);
}


function parseFormulaReference(reference: string): { sheetName: string; cellAddress: string } | null {
  const trimmed = reference.trim();
  const quotedMatch = trimmed.match(/^'((?:[^']|'')+)'!([$]?[A-Z]+[$]?\d+)$/i);
  if (quotedMatch) {
    return {
      sheetName: quotedMatch[1].replace(/''/g, "'"),
      cellAddress: quotedMatch[2].replace(/\$/g, '').toUpperCase(),
    };
  }

  const plainMatch = trimmed.match(/^([^!'()]+)!([$]?[A-Z]+[$]?\d+)$/i);
  if (plainMatch) {
    return {
      sheetName: plainMatch[1].trim(),
      cellAddress: plainMatch[2].replace(/\$/g, '').toUpperCase(),
    };
  }

  return null;
}

function getFormulaReference(formula: string): { sheetName: string; cellAddress: string } | null {
  const normalizedFormula = formula.trim().replace(/^=/, '').trim();
  const concatenateMatch = normalizedFormula.match(/^CONCATENATE\((.+)\)$/i);
  if (concatenateMatch) {
    return parseFormulaReference(concatenateMatch[1]);
  }

  return parseFormulaReference(normalizedFormula);
}

function getWorkbookCellText(workbook: XLSX.WorkBook, sheet: XLSX.WorkSheet, row: number, col: number): string {
  const cell = getCell(sheet, row, col);
  if (!cell) {
    return '';
  }

  const formula = typeof cell.f === 'string' ? cell.f : '';
  if (formula) {
    const reference = getFormulaReference(formula);
    if (reference) {
      const referencedSheet = workbook.Sheets[reference.sheetName];
      if (referencedSheet) {
        const decoded = XLSX.utils.decode_cell(reference.cellAddress);
        const referencedText = getCellText(referencedSheet, decoded.r + 1, decoded.c + 1);
        if (referencedText && referencedText !== '0') {
          return referencedText;
        }
      }
    }
  }

  return getCellText(sheet, row, col);
}

function isGenericHeader(value: string): boolean {
  const normalized = normalizeName(value);
  return GENERIC_HEADER_WORDS.some((word) => normalized === word || normalized.includes(word));
}

function isMonthLike(value: string): boolean {
  const normalized = normalizeName(value);
  if (/^\d{1,2}$/.test(normalized)) {
    const number = Number(normalized);
    return number >= 1 && number <= 12;
  }

  return [
    'январ',
    'феврал',
    'март',
    'апрел',
    'май',
    'июн',
    'июл',
    'август',
    'сентябр',
    'октябр',
    'ноябр',
    'декабр',
    'сен',
    'окт',
    'ноя',
    'дек',
  ].some((chunk) => normalized.includes(chunk));
}

function isSimpleDay(value: string): boolean {
  return /^\d{1,2}$/.test(normalizeName(value));
}

function isFullDate(value: string): boolean {
  return /^\d{1,2}[./-]\d{1,2}([./-]\d{2,4})?$/.test(normalizeName(value));
}

function buildLessonLabel(monthLabel: string | null, dayLabel: string | null, columnLetter: string): string {
  const month = monthLabel ? normalizeSpaces(monthLabel) : '';
  const day = dayLabel ? normalizeSpaces(dayLabel) : '';

  if (month && day) {
    if (isFullDate(month)) {
      return `${month} • ${day}`;
    }

    if (isMonthLike(month) && isSimpleDay(day)) {
      return `${day}.${month}`;
    }

    return `${day} • ${month}`;
  }

  if (day) {
    return day;
  }

  if (month) {
    return month;
  }

  return `Колонка ${columnLetter}`;
}

function parseNumericGrade(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 1 && value <= 5) {
      return value;
    }

    return null;
  }

  const normalized = normalizeName(value);
  const match = normalized.match(/^([1-5])([+-])?$/);
  return match ? Number(match[1]) : null;
}

function parseNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  const normalized = normalizeText(value).replace(',', '.');
  if (!normalized) {
    return null;
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function collectNumberedRows(sheet: XLSX.WorkSheet): Array<{ row: number; name: string }> {
  const ref = sheet['!ref'];
  if (!ref) {
    return [];
  }

  const range = XLSX.utils.decode_range(ref);
  const rows: Array<{ row: number; name: string }> = [];

  // Ниже блока с темами занятий студентов уже нет: там свои нумерованные
  // строки («1. Значение информации»), и без этой границы темы попадали
  // в список группы как студенты.
  const lastRow = findTopicHeaderRow(sheet, range.e.r + 1) ?? range.e.r + 1;

  for (let row = 1; row <= lastRow; row += 1) {
    if (!isStudentNumber(getOwnCellValue(sheet, row, 1))) {
      continue;
    }

    const name = getOwnCellText(sheet, row, 2);
    if (!name) {
      continue;
    }

    rows.push({ row, name });
  }

  return rows;
}

/**
 * Ищет название группы в шапке листа.
 *
 * Читает клетки напрямую: подпись с учебным годом часто объединена
 * на всю ширину листа, и при обычном чтении она «растекалась» в любую
 * клетку шапки — журнал получал имя вроде «26/27-Д».
 */
function detectGroupName(workbook: XLSX.WorkBook): string | null {
  for (const sheetName of workbook.SheetNames) {
    if (EXCLUDED_SHEETS.has(sheetName)) {
      continue;
    }

    const sheet = workbook.Sheets[sheetName];

    for (let row = 1; row <= 6; row += 1) {
      for (let col = 1; col <= 4; col += 1) {
        const candidate = getOwnCellText(sheet, row, col);
        if (looksLikeGroupName(candidate)) {
          return formatGroupName(candidate);
        }
      }
    }
  }

  return null;
}

function buildRoster(workbook: XLSX.WorkBook): RosterInfo {
  let bestSheet: XLSX.WorkSheet | null = null;
  let bestRows: Array<{ row: number; name: string }> = [];

  for (const sheetName of workbook.SheetNames) {
    if (EXCLUDED_SHEETS.has(sheetName)) {
      continue;
    }

    const sheet = workbook.Sheets[sheetName];
    const rows = collectNumberedRows(sheet);

    if (rows.length > bestRows.length) {
      bestRows = rows;
      bestSheet = sheet;
    }
  }

  if (!bestSheet || bestRows.length === 0) {
    const sheetNames = workbook.SheetNames.filter((name) => !EXCLUDED_SHEETS.has(name));
    const seen = sheetNames.length ? `Просмотрены листы: ${sheetNames.join(', ')}.` : 'В файле нет ни одного листа с предметом.';

    throw new Error(
      'Не удалось определить список студентов в журнале. ' +
        'Номер студента должен стоять в первом столбце, фамилия — во втором. ' +
        seen,
    );
  }

  return {
    groupName: detectGroupName(workbook),
    students: bestRows.map((entry) => entry.name),
  };
}

// Заголовки итоговых столбцов. В журнале такой блок может стоять
// не только в конце листа, но и после каждого месяца.
const SUMMARY_HEADER_WORDS = ['средний', 'уваж', 'неуваж', 'пропуск', 'итог', 'аттестац', 'экзамен'];

function isSummaryHeader(headerText: string): boolean {
  return SUMMARY_HEADER_WORDS.some((word) => headerText.includes(word));
}

function findSummaryColumns(
  sheet: XLSX.WorkSheet,
  maxColumn: number,
): {
  averageCol: number | null;
  validCol: number | null;
  invalidCol: number | null;
  summaryColumns: Set<number>;
} {
  let averageCol: number | null = null;
  let validCol: number | null = null;
  let invalidCol: number | null = null;
  const summaryColumns = new Set<number>();

  for (const headerRow of [3, 4]) {
    for (let col = 1; col <= maxColumn; col += 1) {
      const header = normalizeName(getCellText(sheet, headerRow, col));

      if (!header) {
        continue;
      }

      if (isSummaryHeader(header)) {
        summaryColumns.add(col);
      }

      if (!averageCol && header.includes('средний')) {
        averageCol = col;
      }

      if (!validCol && header.includes('уваж')) {
        validCol = col;
      }

      if (!invalidCol && header.includes('неуваж')) {
        invalidCol = col;
      }
    }
  }

  return { averageCol, validCol, invalidCol, summaryColumns };
}

// Подписи из шапки бланка. Это не названия предметов, показывать их нельзя.
const SUBJECT_NAME_PLACEHOLDERS = new Set([
  'наименование предмета',
  'наименование дисциплины',
  'название предмета',
  'название дисциплины',
  'предмет',
  'дисциплина',
  'фио преподавателя',
  'преподаватель',
]);

function isPlaceholderSubjectName(value: string): boolean {
  return SUBJECT_NAME_PLACEHOLDERS.has(normalizeName(value));
}

function detectSubjectName(sheet: XLSX.WorkSheet, fallback: string): string {
  // Раньше подпись отсеивалась только в C1, а из A1 бралась как есть,
  // и вкладка предмета называлась «Наименование предмета».
  // Только первая строка: во второй стоит преподаватель, его брать нельзя.
  const candidates = [getCellText(sheet, 1, 3), getCellText(sheet, 1, 1)];

  for (const candidate of candidates) {
    if (candidate && !isPlaceholderSubjectName(candidate)) {
      return candidate;
    }
  }

  return fallback;
}

function detectTeacherName(sheet: XLSX.WorkSheet): string | null {
  const c2 = getCellText(sheet, 2, 3);
  if (c2 && normalizeName(c2) !== 'фио преподавателя') {
    return c2;
  }

  const a2 = getCellText(sheet, 2, 1);
  if (a2 && !normalizeName(a2).includes('преподавателя')) {
    return a2;
  }

  return null;
}

function buildLessonColumns(
  sheet: XLSX.WorkSheet,
  maxColumn: number,
  summaryColumns: Set<number>,
  rosterRows: number[],
): SheetLessonColumn[] {
  const columns: SheetLessonColumn[] = [];
  const occurrences = new Map<string, number>();
  let lastMonthLabel = '';

  // Идём по всей ширине листа, а не до первого столбца «Средний».
  // В журнале итоговый блок может повторяться после каждого месяца,
  // и всё, что стояло за первым таким блоком, раньше терялось.
  for (let col = 3; col <= maxColumn; col += 1) {
    if (summaryColumns.has(col)) {
      lastMonthLabel = '';
      continue;
    }

    const rawMonthLabel = getCellText(sheet, 3, col);
    if (rawMonthLabel) {
      lastMonthLabel = rawMonthLabel;
    }

    const monthLabel = rawMonthLabel || lastMonthLabel || null;
    const dayLabel = getCellText(sheet, 4, col) || null;
    const headerText = normalizeName(`${monthLabel || ''} ${dayLabel || ''}`);

    if (isSummaryHeader(headerText)) {
      continue;
    }

    const sampleValues = rosterRows
      .map((row) => getOwnCellValue(sheet, row, col))
      .filter((value) => !isNil(value) && normalizeText(value) !== '');

    const hasMeaningfulValue = sampleValues.length > 0;

    if (!hasMeaningfulValue && (!monthLabel && !dayLabel)) {
      continue;
    }

    if (col === 3 && (headerText.includes('здоровья') || headerText.includes('группа'))) {
      continue;
    }

    if (!hasMeaningfulValue && (isGenericHeader(monthLabel || '') || isGenericHeader(dayLabel || ''))) {
      continue;
    }

    const columnLetter = XLSX.utils.encode_col(col - 1);
    const label = buildLessonLabel(monthLabel || null, dayLabel || null, columnLetter);
    // Учитываем и пустые клетки. Позднее заполнение первой пары не сдвинет вторую.
    const occurrence = (occurrences.get(label) ?? 0) + 1;
    occurrences.set(label, occurrence);
    columns.push({
      index: col,
      column: columnLetter,
      monthLabel: monthLabel ? normalizeSpaces(monthLabel) : null,
      dayLabel: dayLabel ? normalizeSpaces(dayLabel) : null,
      label,
      ...(occurrence > 1 ? { occurrence } : {}),
    });
  }

  return columns;
}

function isTopicHeaderRow(sheet: XLSX.WorkSheet, row: number): boolean {
  const col1 = normalizeName(getCellText(sheet, row, 1));
  const col2 = normalizeName(getCellText(sheet, row, 2));
  return col1 === 'дата' && (col2.includes('тема') || col2.includes('дз'));
}

/** Строка «Дата | Тема занятия», с которой начинается блок тем. */
function findTopicHeaderRow(sheet: XLSX.WorkSheet, lastRow: number): number | null {
  for (let row = 1; row <= lastRow; row += 1) {
    if (isTopicHeaderRow(sheet, row)) {
      return row;
    }
  }

  return null;
}

function parseLessonTopics(sheet: XLSX.WorkSheet): LessonTopic[] {
  const ref = sheet['!ref'];
  if (!ref) {
    return [];
  }

  const range = XLSX.utils.decode_range(ref);
  const headerRow = findTopicHeaderRow(sheet, range.e.r + 1);

  if (!headerRow) {
    return [];
  }

  const topics: LessonTopic[] = [];
  let blankStreak = 0;

  for (let row = headerRow + 1; row <= range.e.r + 1; row += 1) {
    const dateLabel = getCellText(sheet, row, 1);
    const topic = getCellText(sheet, row, 2);
    // Доп. колонки читаем напрямую: если тема объединена на несколько
    // столбцов, при обычном чтении она повторилась бы в «extra».
    const extraParts = [getOwnCellText(sheet, row, 3), getOwnCellText(sheet, row, 4)]
      .filter((part) => part && part !== topic && part !== dateLabel);

    if (!dateLabel && !topic && extraParts.length === 0) {
      blankStreak += 1;
      if (blankStreak >= 3) {
        break;
      }
      continue;
    }

    blankStreak = 0;

    if (!dateLabel && !topic) {
      continue;
    }

    topics.push({
      row,
      dateLabel: dateLabel || `Строка ${row}`,
      topic: topic || '—',
      extra: extraParts.length ? extraParts.join(' • ') : null,
    });
  }

  return topics;
}

function buildBlankSubject(sheetName: string, subjectName: string, teacherName: string | null): SubjectSummary {
  return {
    sheetName,
    subjectName,
    teacherName,
    average: null,
    absences: {
      valid: 0,
      invalid: 0,
    },
    grades: [],
    lessonTopics: [],
  };
}

/**
 * Сколько столбцов занятий накрывает объединение, начинающееся в этой клетке.
 *
 * Считаем не столбцы Excel, а столбцы таблицы на сайте: между датами
 * попадаются итоговые столбцы, которые в журнал не выводятся.
 */
function countCoveredLessons(
  sheet: XLSX.WorkSheet,
  row: number,
  col: number,
  lessonColumns: SheetLessonColumn[],
  position: number,
): number {
  const merge = getMergeStartingAt(sheet, row, col);
  if (!merge || merge.e.c <= merge.s.c) {
    return 1;
  }

  let span = 1;
  for (let next = position + 1; next < lessonColumns.length; next += 1) {
    if (lessonColumns[next].index - 1 > merge.e.c) {
      break;
    }
    span += 1;
  }

  return span;
}

function parseStudentSubject(
  sheet: XLSX.WorkSheet,
  row: number | null,
  lessonColumns: SheetLessonColumn[],
  subjectName: string,
  teacherName: string | null,
  sheetName: string,
  lessonTopics: LessonTopic[],
): SubjectSummary {
  if (!row) {
    return {
      ...buildBlankSubject(sheetName, subjectName, teacherName),
      lessonTopics,
    };
  }

  const grades: GradeEntry[] = [];
  const numericGrades: number[] = [];
  const absences: AbsenceSummary = { valid: 0, invalid: 0 };

  // Столбцы, накрытые объединением слева: их значение уже учтено,
  // и отдельными клетками они не выводятся.
  let coveredUntil = -1;

  for (const [position, lesson] of lessonColumns.entries()) {
    if (position <= coveredUntil) {
      continue;
    }

    const rawValue = getOwnCellValue(sheet, row, lesson.index);
    const stringValue = getOwnCellText(sheet, row, lesson.index);

    if (!stringValue) {
      continue;
    }

    const span = countCoveredLessons(sheet, row, lesson.index, lessonColumns, position);
    if (span > 1) {
      coveredUntil = position + span - 1;
    }

    const tone = classifyMarkValue(stringValue).tone;
    if (tone === 'valid-absence') {
      absences.valid += 1;
    }

    if (tone === 'absence') {
      absences.invalid += 1;
    }

    const numericGrade = parseNumericGrade(rawValue);
    if (numericGrade !== null) {
      numericGrades.push(numericGrade);
    }

    grades.push({
      column: lesson.column,
      monthLabel: lesson.monthLabel,
      dayLabel: lesson.dayLabel,
      label: lesson.label,
      ...(lesson.occurrence ? { occurrence: lesson.occurrence } : {}),
      value: stringValue,
      ...(span > 1 ? { span } : {}),
    });
  }

  return {
    sheetName,
    subjectName,
    teacherName,
    average: numericGrades.length ? roundTo(numericGrades.reduce((sum, value) => sum + value, 0) / numericGrades.length) : null,
    absences,
    grades,
    lessonTopics,
  };
}

function buildRowResolver(sheet: XLSX.WorkSheet): (studentName: string, index: number) => number | null {
  const numberedRows = collectNumberedRows(sheet);

  if (numberedRows.length > 0) {
    const rowsByName = new Map<string, number | null>();

    for (const entry of numberedRows) {
      const name = normalizeName(entry.name);
      rowsByName.set(name, rowsByName.has(name) ? null : entry.row);
    }

    return (studentName: string) => rowsByName.get(normalizeName(studentName)) ?? null;
  }

  const fallbackStartRow = 5;
  return (studentName: string, index: number) => {
    const row = fallbackStartRow + index;
    const name = getOwnCellText(sheet, row, 2);
    return !name || normalizeName(name) === normalizeName(studentName) ? row : null;
  };
}

function isReportCardHeaderRow(sheet: XLSX.WorkSheet, row: number): boolean {
  const col2 = normalizeName(getCellText(sheet, row, 2));
  const col3 = normalizeName(getCellText(sheet, row, 3));
  const col4 = normalizeName(getCellText(sheet, row, 4));

  return col2 === 'дисциплина' && col3.includes('сесси') && col4.includes('средн');
}

function buildFallbackReportCards(students: StudentRecord[]): ReportCard[] {
  return students.map((student) => ({
    studentId: student.id,
    studentName: student.name,
    overallAverage: student.overallAverage,
    totalAbsences: student.totalAbsences,
    totalAbsenceCount: student.totalAbsences.valid + student.totalAbsences.invalid,
    rows: student.subjects.map((subject, index) => ({
      index: index + 1,
      subjectName: subject.subjectName,
      session: null,
      average: subject.average,
      absences: subject.absences,
    })),
  }));
}

function normalizeReportText(value: string): string | null {
  const normalized = normalizeSpaces(value);
  if (!normalized) {
    return null;
  }
  return normalized;
}

function formatReportAverageText(value: string): string {
  const parsed = parseNumber(value);
  if (parsed === null) {
    return value;
  }

  return parsed.toFixed(2).replace('.', ',');
}

function formatReportAverageNumber(value: number | null): string | null {
  if (value === null) {
    return null;
  }

  return value.toFixed(2).replace('.', ',');
}

function appendMissingReportSubjects(rows: ReportCardRow[], matchedStudent: StudentRecord | undefined): ReportCardRow[] {
  if (!matchedStudent) {
    return rows;
  }

  const existingSubjects = new Set(rows.map((row) => normalizeSubjectKey(row.subjectName)));
  const completedRows = [...rows];

  for (const subject of matchedStudent.subjects) {
    const subjectKey = normalizeSubjectKey(subject.subjectName);

    if (!subjectKey || existingSubjects.has(subjectKey)) {
      continue;
    }

    existingSubjects.add(subjectKey);
    completedRows.push({
      index: completedRows.length + 1,
      subjectName: subject.subjectName,
      session: null,
      average: subject.average,
      averageLabel: subject.average === null ? 'Нет оценок' : formatReportAverageNumber(subject.average),
      absences: subject.absences,
      validAbsenceLabel: String(subject.absences.valid ?? 0),
      invalidAbsenceLabel: String(subject.absences.invalid ?? 0),
    });
  }

  return completedRows;
}

function getReportCellText(sheet: XLSX.WorkSheet, row: number, col: number): string {
  const text = getCellText(sheet, row, col);

  if (col === 4 && text) {
    return formatReportAverageText(text);
  }

  return text;
}

function getReportCellNumber(sheet: XLSX.WorkSheet, row: number, col: number): number | null {
  return parseNumber(getReportCellText(sheet, row, col));
}

function parseReportCards(workbook: XLSX.WorkBook, students: StudentRecord[]): ReportCard[] {
  const sheet = workbook.Sheets['Табели'];
  if (!sheet || !sheet['!ref']) {
    return buildFallbackReportCards(students);
  }

  const range = XLSX.utils.decode_range(sheet['!ref']);
  const studentByName = new Map(students.map((student) => [normalizeName(student.name), student]));
  const cards: ReportCard[] = [];
  const blockStarts: number[] = [];

  for (let row = 1; row <= range.e.r + 1; row += 1) {
    const studentName = getWorkbookCellText(workbook, sheet, row, 1);
    if (!studentName) {
      continue;
    }

    if (isReportCardHeaderRow(sheet, row + 2)) {
      blockStarts.push(row);
    }
  }

  for (let index = 0; index < blockStarts.length; index += 1) {
    const startRow = blockStarts[index];
    const endRow = (blockStarts[index + 1] ?? (range.e.r + 2)) - 1;
    const studentName = getWorkbookCellText(workbook, sheet, startRow, 1) || `Студент ${cards.length + 1}`;
    const matchedStudent = studentByName.get(normalizeName(studentName));
    const rows: ReportCardRow[] = [];
    let overallAverage = matchedStudent?.overallAverage ?? null;
    let totalAbsences = matchedStudent?.totalAbsences ?? { valid: 0, invalid: 0 };
    let totalAbsenceCount = totalAbsences.valid + totalAbsences.invalid;

    let totalMarkerRow: number | null = null;
    for (let row = startRow + 3; row <= endRow; row += 1) {
      const markerCol5 = normalizeName(getCellText(sheet, row, 5));
      if (markerCol5.includes('общее количество пропусков')) {
        totalMarkerRow = row;
        break;
      }
    }

    const summaryRow = totalMarkerRow ? totalMarkerRow - 1 : null;
    const subjectsEndRow = summaryRow ? summaryRow - 1 : endRow;

    for (let row = startRow + 3; row <= subjectsEndRow; row += 1) {
      const rowNumberText = normalizeText(getCellValue(sheet, row, 1));
      const subjectName = getCellText(sheet, row, 2);

      if (!isStudentNumber(rowNumberText) || !subjectName) {
        continue;
      }

      const normalizedSubject = normalizeName(subjectName);
      const normalizedSession = normalizeName(getCellText(sheet, row, 3));

      if (normalizedSubject === 'дисциплина' && normalizedSession.includes('сесси')) {
        continue;
      }

      const sessionLabel = normalizeReportText(getReportCellText(sheet, row, 3));
      const averageLabel = normalizeReportText(getReportCellText(sheet, row, 4));
      const validAbsenceLabel = normalizeReportText(getReportCellText(sheet, row, 5));
      const invalidAbsenceLabel = normalizeReportText(getReportCellText(sheet, row, 6));

      rows.push({
        index: Number.parseInt(rowNumberText, 10),
        subjectName,
        session: sessionLabel,
        average: parseNumber(averageLabel),
        averageLabel,
        absences: {
          valid: parseNumber(validAbsenceLabel) ?? 0,
          invalid: parseNumber(invalidAbsenceLabel) ?? 0,
        },
        validAbsenceLabel,
        invalidAbsenceLabel,
      });
    }

    if (summaryRow && summaryRow >= startRow + 3) {
      const summaryAverage = getReportCellNumber(sheet, summaryRow, 4);
      const summaryValid = getReportCellNumber(sheet, summaryRow, 5);
      const summaryInvalid = getReportCellNumber(sheet, summaryRow, 6);

      if (summaryAverage !== null) {
        overallAverage = summaryAverage;
      }

      totalAbsences = {
        valid: summaryValid ?? 0,
        invalid: summaryInvalid ?? 0,
      };
    }

    if (totalMarkerRow && totalMarkerRow + 1 <= endRow) {
      const totalValue = getReportCellNumber(sheet, totalMarkerRow + 1, 5);
      if (totalValue !== null) {
        totalAbsenceCount = totalValue;
      } else {
        totalAbsenceCount = totalAbsences.valid + totalAbsences.invalid;
      }
    } else {
      totalAbsenceCount = totalAbsences.valid + totalAbsences.invalid;
    }

    const rowsWithMissingSubjects = appendMissingReportSubjects(rows, matchedStudent);

    const normalizedRows = rowsWithMissingSubjects.map((row, rowIndex) => ({
      ...row,
      index: rowIndex + 1,
    }));

    if (normalizedRows.length) {
      cards.push({
        studentId: matchedStudent?.id ?? cards.length + 1,
        studentName: matchedStudent?.name ?? studentName,
        overallAverage,
        totalAbsences,
        totalAbsenceCount,
        rows: normalizedRows,
      });
    }
  }

  if (!cards.length) {
    return buildFallbackReportCards(students);
  }

  return cards.sort((a, b) => a.studentId - b.studentId);
}

function parseWorkbook(buffer: Buffer, fileInfo: JournalFileResult): JournalData {
  const workbook = XLSX.read(buffer, {
    type: 'buffer',
    cellDates: true,
    dense: false,
  });

  const roster = buildRoster(workbook);
  const students: StudentRecord[] = roster.students.map((name, index) => ({
    id: index + 1,
    name,
    overallAverage: null,
    totalAbsences: {
      valid: 0,
      invalid: 0,
    },
    subjects: [],
  }));

  const subjectMeta: SubjectMeta[] = [];

  for (const sheetName of workbook.SheetNames) {
    if (EXCLUDED_SHEETS.has(sheetName)) {
      continue;
    }

    const sheet = workbook.Sheets[sheetName];
    const ref = sheet['!ref'];
    if (!ref) {
      continue;
    }

    const range = XLSX.utils.decode_range(ref);
    const maxColumn = range.e.c + 1;
    const { averageCol, summaryColumns } = findSummaryColumns(sheet, maxColumn);

    if (!averageCol) {
      continue;
    }

    const subjectName = detectSubjectName(sheet, sheetName);
    const teacherName = detectTeacherName(sheet);
    const rowResolver = buildRowResolver(sheet);
    const resolvedRows = roster.students
      .map((studentName, index) => rowResolver(studentName, index))
      .filter((row): row is number => row !== null);
    const lessonColumns = buildLessonColumns(sheet, maxColumn, summaryColumns, resolvedRows);
    const lessonTopics = parseLessonTopics(sheet);

    subjectMeta.push({
      sheetName,
      subjectName,
      teacherName,
    });

    students.forEach((student, index) => {
      const row = rowResolver(student.name, index);
      const subject = parseStudentSubject(sheet, row, lessonColumns, subjectName, teacherName, sheetName, lessonTopics);
      student.subjects.push(subject);
      student.totalAbsences.valid += subject.absences.valid;
      student.totalAbsences.invalid += subject.absences.invalid;
    });
  }

  for (const student of students) {
    const averages = student.subjects
      .map((subject) => subject.average)
      .filter((value): value is number => value !== null);

    student.overallAverage = averages.length
      ? roundTo(averages.reduce((sum, value) => sum + value, 0) / averages.length)
      : null;
  }

  const reportCards = parseReportCards(workbook, students);

  return {
    // Обычно главнее шапка журнала; подтверждённое имя источника может
    // переопределить её, если Excel скопирован из чужого шаблона.
    groupName:
      (fileInfo.groupNameOverride
        ? formatGroupName(fileInfo.groupNameOverride)
        : pickGroupName(fileInfo.groupNameHint ?? filenameToGroupName(fileInfo.fileName ?? ''), roster.groupName)) || null,
    source: fileInfo.source,
    // Наружу отдаём только вид источника: внутренний путь кэша и публичная
    // ссылка на Яндекс.Диск не должны попадать в ответ /api/journal.
    sourceDetails: fileInfo.source === 'local' ? (fileInfo.fileName ?? 'локальный файл') : 'Яндекс.Диск',
    updatedAt: new Date().toISOString(),
    studentCount: students.length,
    subjectCount: subjectMeta.length,
    subjects: subjectMeta,
    students,
    reportCards,
  };
}

export function parseJournalWorkbook(buffer: Buffer, fileInfo: JournalFileResult): JournalData {
  return parseWorkbook(buffer, fileInfo);
}
