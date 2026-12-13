interface PublicJournalReplacement {
  oldUrl: string;
  url: string;
  groupId: string;
  groupName: string;
  overrideWorkbookGroupName?: boolean;
}

/** Сохраняем адрес группы и подписки, когда у её Excel-файла меняется ссылка. */
export const PUBLIC_JOURNAL_REPLACEMENTS: readonly PublicJournalReplacement[] = [
  {
    oldUrl: 'https://disk.yandex.ru/i/jr0lr00cUQp0FQ',
    url: 'https://disk.yandex.ru/d/AHWThZMsG2LgWw',
    groupId: 'X0p3qpi4K5zZhKZU',
    groupName: 'ИСиП(Р)-24/1',
    overrideWorkbookGroupName: true,
  },
  {
    oldUrl: 'https://disk.yandex.ru/i/NIRLGEBZ9kcE8g',
    url: 'https://disk.yandex.ru/d/x041abF0003swg',
    groupId: 'AUdmADooLxxqFu79',
    groupName: 'ПД-25/1',
  },
];

export function publicJournalReplacementForLink(url?: string): PublicJournalReplacement | undefined {
  return PUBLIC_JOURNAL_REPLACEMENTS.find((replacement) => replacement.url === url || replacement.oldUrl === url);
}
