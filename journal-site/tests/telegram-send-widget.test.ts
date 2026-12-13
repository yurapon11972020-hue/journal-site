import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetWidgetApiPauseForTests, sendCardAnimation, sendNotificationText, sendWidget, widgetDeliveryNote } from '@/lib/telegram';

const fetchMock = vi.fn();
const MAIN = 'https://api.telegram.org/bot123:abc/sendWidget';
const WIDGET = { html: '<b>карточка</b>', caption: 'подпись' };

function reply(status: number, body: object): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const notFound = () => reply(404, { ok: false, error_code: 404, description: 'Not Found' });
const sent = () => reply(200, { ok: true, result: { message_id: 5 } });

beforeEach(() => {
  process.env.TELEGRAM_BOT_TOKEN = '123:abc';
  resetWidgetApiPauseForTests();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
  delete process.env.TELEGRAM_BOT_TOKEN;
});

describe('отправка карточки (sendWidget)', () => {
  it('не пытается отправить HTML-виджет в группу', async () => {
    expect(await sendWidget(-42, WIDGET)).toBe('failed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('отправляет HTML-виджет через Bot API', async () => {
    fetchMock.mockResolvedValueOnce(sent());

    expect(await sendWidget(42, WIDGET)).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(MAIN);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ chat_id: 42, html: WIDGET.html, caption: 'подпись', parse_mode: 'HTML' });
    expect(widgetDeliveryNote()).toContain('принял Telegram');
  });

  it('запрет HTML-карточек в одном чате не тормозит отправку карточек в другом', async () => {
    fetchMock.mockResolvedValueOnce(reply(400, { ok: false, description: 'Bad Request: INPUT_MEDIA_WIDGET_NOT_ALLOWED' }))
      .mockResolvedValueOnce(sent()).mockResolvedValueOnce(sent());

    expect(await sendWidget(42, WIDGET)).toBe('failed');
    expect(widgetDeliveryNote()).toContain('Telegram отклонил HTML-карточку');
    expect(await sendWidget(42, WIDGET)).toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await sendWidget(43, WIDGET)).toBe('sent');
    expect(await sendWidget(42, WIDGET, undefined, { ignorePause: true })).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('ошибка про само сообщение не уходит на другой сервер и не ставит паузу', async () => {
    fetchMock.mockResolvedValueOnce(reply(400, { ok: false, description: 'Bad Request: INPUT_MEDIA_WIDGET_TOO_LARGE' }))
      .mockResolvedValueOnce(sent());

    expect(await sendWidget(42, WIDGET)).toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(widgetDeliveryNote()).toContain('INPUT_MEDIA_WIDGET_TOO_LARGE');
    expect(await sendWidget(42, WIDGET)).toBe('sent');
  });

  it('если метод недоступен, 15 минут не спрашивает, а проверка владельца спрашивает сразу', async () => {
    fetchMock.mockResolvedValueOnce(notFound());

    expect(await sendWidget(42, WIDGET)).toBe('failed');
    expect(widgetDeliveryNote()).toContain('Telegram ответил «Not Found»');
    expect(widgetDeliveryNote()).toContain('попробует снова через 15 мин.');

    expect(await sendWidget(42, WIDGET)).toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(sent()).mockResolvedValueOnce(sent());
    expect(await sendWidget(42, WIDGET, undefined, { ignorePause: true })).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await sendWidget(42, WIDGET)).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('без ответа сервера карточку не повторяет и 15 минут шлёт текстом', async () => {
    fetchMock.mockRejectedValueOnce(new Error('The operation was aborted due to timeout'));

    expect(await sendWidget(42, WIDGET)).toBe('unknown');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(widgetDeliveryNote()).toContain('попробует снова через 15 мин.');
    expect(await sendWidget(42, WIDGET)).toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('до первой карточки так и говорит', () => {
    expect(widgetDeliveryNote()).toBe('С последнего перезапуска сервера карточек ещё не отправлялось.');
  });
});

it('передаёт анимацию в sendAnimation вместе с полной подписью и кнопками', async () => {
  fetchMock.mockResolvedValueOnce(sent());
  const caption = '<b>Лекция в 08:30</b>\nЭлектронный журнал';
  const buttons = [[{ text: 'Подключиться', url: 'https://example.com/room' }]];

  expect(await sendCardAnimation(42, caption, buttons)).toBe('sent');

  const [url, request] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.telegram.org/bot123:abc/sendAnimation');
  expect(request.headers).toBeUndefined();
  const form = request.body as FormData;
  expect(form.get('caption')).toBe(caption);
  expect(form.get('protect_content')).toBe('true');
  expect(JSON.parse(form.get('reply_markup') as string)).toEqual({ inline_keyboard: buttons });
  const gif = form.get('animation') as Blob;
  expect(gif.type).toBe('image/gif');
  const metadata = await sharp(Buffer.from(await gif.arrayBuffer()), { animated: true }).metadata();
  expect(metadata.format).toBe('gif');
  expect(metadata.pages).toBeGreaterThan(1);
  expect(await sendCardAnimation(42, `<b>${'я'.repeat(1025)}</b>`)).toBe('failed');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('отличает лимит Telegram от блокировки бота и тайм-аута', async () => {
  fetchMock.mockResolvedValueOnce(reply(429, { ok: false, error_code: 429, description: 'Too Many Requests' }))
    .mockResolvedValueOnce(reply(403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }))
    .mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce(sent());

  expect(await sendNotificationText(42, 'Новая оценка')).toBe('retry');
  expect(await sendNotificationText(42, 'Новая оценка')).toBe('refused');
  expect(await sendNotificationText(42, 'Новая оценка')).toBe('unknown');
  expect(await sendNotificationText(42, 'Новая оценка')).toBe('sent');
});
