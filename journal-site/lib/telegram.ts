import type { AnimationPreview } from './widgets/animation';

const TELEGRAM_API = 'https://api.telegram.org';

export interface InlineButton {
  text: string;
  callback_data?: string;
  web_app?: { url: string };
  url?: string;
}

export function getBotToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    throw new Error('Не задан TELEGRAM_BOT_TOKEN. Добавь его в переменные окружения.');
  }
  return token;
}

export function getWebhookSecret(): string | undefined {
  return process.env.TELEGRAM_WEBHOOK_SECRET?.trim() || undefined;
}

interface TelegramCall<T> {
  result: T | null;
  /** HTTP-статус ответа; 0 — ответа не было (сеть, тайм-аут). */
  status: number;
  /** Объяснение Telegram при ошибке: «Not Found», «Bad Request: …». */
  description: string;
}

async function tgCall<T>(
  method: string,
  payload: Record<string, unknown> | FormData,
  timeoutMs?: number,
): Promise<TelegramCall<T>> {
  const token = getBotToken();
  const multipart = payload instanceof FormData;
  try {
    const response = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
      method: 'POST',
      headers: multipart ? undefined : { 'Content-Type': 'application/json' },
      body: multipart ? payload : JSON.stringify(payload),
      cache: 'no-store',
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });

    const data = (await response.json().catch(() => null)) as {
      ok?: boolean; result?: T; description?: string; error_code?: number;
    } | null;

    if (!data?.ok) {
      const description = data?.description || `HTTP ${response.status}`;
      console.error(`[telegram] ${method} failed:`, description);
      return { result: null, status: data?.error_code ?? response.status, description };
    }

    return { result: data.result ?? null, status: response.status, description: '' };
  } catch (error) {
    console.error(`[telegram] ${method} error:`, error);
    return { result: null, status: 0, description: error instanceof Error ? error.message : 'нет ответа' };
  }
}

async function tg<T = unknown>(method: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<T | null> {
  return (await tgCall<T>(method, payload, timeoutMs)).result;
}

/** HTML-виджет (HTMLBubbles) и подпись к нему для старых клиентов и списка чатов. */
export interface WidgetPayload {
  html: string;
  caption?: string;
  preview?: AnimationPreview;
}

/** Не повторяем запрос на каждое сообщение, если Telegram временно не принимает карточки. */
const WIDGET_API_PAUSE_MS = 15 * 60 * 1000;
const WIDGET_NOT_ALLOWED = 'INPUT_MEDIA_WIDGET_NOT_ALLOWED';

interface WidgetApiState {
  pausedUntil: number;
  chatPauses: Map<number, number>;
  lastAttempt: { at: number; ok: boolean; chatId: number; description: string } | null;
  animationConfirmed?: boolean;
}

/** Общее на процесс: уведомления и бот могут жить в разных сборках Next.js. */
function widgetApi(): WidgetApiState {
  const store = globalThis as typeof globalThis & { [key: symbol]: WidgetApiState | undefined };
  const key = Symbol.for('journal.telegram.widgetApi');
  store[key] ??= { pausedUntil: 0, chatPauses: new Map(), lastAttempt: null };
  return store[key];
}

/**
 * Итог отправки карточки:
 * sent — Telegram её принял; failed — не принял, можно использовать следующий формат;
 * unknown — карточка могла дойти, следующий формат стал бы повтором.
 */
export type WidgetDelivery = 'sent' | 'failed' | 'unknown';

/** Telegram поддерживает HTML-виджеты в личных чатах с ботом. */
export async function sendWidget(
  chatId: number,
  widget: WidgetPayload,
  buttons?: InlineButton[][],
  options: { ignorePause?: boolean } = {},
): Promise<WidgetDelivery> {
  if (chatId <= 0) return 'failed';
  const state = widgetApi();
  const now = Date.now();
  const chatPause = state.chatPauses.get(chatId) ?? 0;
  if (!options.ignorePause && now < Math.max(state.pausedUntil, chatPause)) return 'failed';
  if (chatPause <= now) state.chatPauses.delete(chatId);

  const payload = {
    chat_id: chatId,
    html: widget.html,
    caption: widget.caption || undefined,
    parse_mode: widget.caption ? 'HTML' : undefined,
    reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
  };
  const { result, status, description } = await tgCall<{ message_id?: number }>('sendWidget', payload, 8_000);
  state.lastAttempt = { at: Date.now(), ok: result !== null, chatId, description };
  if (result !== null) {
    state.pausedUntil = 0;
    state.chatPauses.delete(chatId);
    return 'sent';
  }
  const until = Date.now() + WIDGET_API_PAUSE_MS;
  if (status === 0 || (status >= 200 && status < 300)) {
    // Без подтверждения не отправляем текст вдогонку: карточка могла дойти.
    state.pausedUntil = until;
    return 'unknown';
  }
  if (description.includes(WIDGET_NOT_ALLOWED)) {
    for (const [id, pausedUntil] of state.chatPauses) {
      if (pausedUntil <= now) state.chatPauses.delete(id);
    }
    state.chatPauses.set(chatId, until);
  } else if (status === 401 || status === 404 || status === 429 || status >= 500) {
    state.pausedUntil = until;
  }
  return 'failed';
}

/** Поддерживаемый Telegram GIF для чатов, где HTML-виджет отклонён. */
export async function sendCardAnimation(
  chatId: number,
  caption: string,
  buttons?: InlineButton[][],
  preview?: AnimationPreview,
): Promise<WidgetDelivery> {
  if (chatId <= 0) return 'failed';

  let gif: Buffer | null;
  try {
    const { renderCardAnimation } = await import('./widgets/animation');
    gif = await renderCardAnimation(caption, preview);
  } catch (error) {
    console.error('[карточки] Не удалось собрать GIF:', error);
    return 'failed';
  }
  if (!gif) return 'failed';

  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('animation', new Blob([new Uint8Array(gif)], { type: 'image/gif' }), 'journal.gif');
  form.set('caption', caption);
  form.set('parse_mode', 'HTML');
  form.set('protect_content', 'true');
  if (buttons) form.set('reply_markup', JSON.stringify({ inline_keyboard: buttons }));

  const { result, status } = await tgCall('sendAnimation', form, 8_000);
  if (result !== null) {
    const state = widgetApi();
    if (!state.animationConfirmed) console.info('[карточки] Telegram принял GIF через sendAnimation.');
    state.animationConfirmed = true;
    return 'sent';
  }
  return status === 0 || (status >= 200 && status < 300) ? 'unknown' : 'failed';
}

/** Что было с последней карточкой — для владельца бота (команда /widgets). */
export function widgetDeliveryNote(now = Date.now()): string {
  const state = widgetApi();
  const attempt = state.lastAttempt;
  if (!attempt) return 'С последнего перезапуска сервера карточек ещё не отправлялось.';

  const time = new Date(attempt.at).toLocaleTimeString('ru-RU', { timeZone: 'Asia/Yekaterinburg', hour: '2-digit', minute: '2-digit' });
  if (attempt.ok) {
    return `Последнюю карточку в ${time} принял Telegram.`;
  }
  const pausedUntil = Math.max(state.pausedUntil, state.chatPauses.get(attempt.chatId) ?? 0);
  if (attempt.description.includes(WIDGET_NOT_ALLOWED)) {
    return `В ${time} Telegram отклонил HTML-карточку (${WIDGET_NOT_ALLOWED}). Для этого чата бот использует GIF или текст с кнопками.`;
  }
  const pause = pausedUntil > now
    ? ` Пока бот шлёт обычные сообщения и попробует снова через ${Math.ceil((pausedUntil - now) / 60_000)} мин.`
    : '';
  return `Последняя попытка в ${time} не удалась: Telegram ответил «${escapeHtml(attempt.description)}».${pause}`;
}

/** Только для тестов: забыть паузу и последнюю попытку. */
export function resetWidgetApiPauseForTests(): void {
  const state = widgetApi();
  state.pausedUntil = 0;
  state.chatPauses.clear();
  state.lastAttempt = null;
  state.animationConfirmed = false;
}

export async function sendMessage(chatId: number, text: string, buttons?: InlineButton[][]): Promise<void> {
  await tg('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
  });
}

export type NotificationDelivery = 'sent' | 'retry' | 'refused' | 'unknown';

/** Доставку можно повторять после явного временного отказа Telegram. */
export async function sendNotificationText(chatId: number, text: string, buttons?: InlineButton[][]): Promise<NotificationDelivery> {
  const { result, status } = await tgCall('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
  }, 10_000);
  if (result !== null) return 'sent';
  if (status === 0 || (status >= 200 && status < 300)) return 'unknown';
  return status === 429 || status >= 500 ? 'retry' : 'refused';
}

/** Возвращает подтверждение Telegram для обычного сообщения. */
export async function sendMessageChecked(chatId: number, text: string, buttons?: InlineButton[][]): Promise<boolean> {
  return (await sendNotificationText(chatId, text, buttons)) === 'sent';
}

export async function editMessage(chatId: number, messageId: number, text: string, buttons?: InlineButton[][]): Promise<boolean> {
  const result = await tg('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
  });
  return result !== null;
}

/** Меняет только кнопки под сообщением — так переключатели работают и под карточкой. */
export async function editReplyMarkup(chatId: number, messageId: number, buttons: InlineButton[][]): Promise<boolean> {
  const result = await tg('editMessageReplyMarkup', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: buttons },
  });
  return result !== null;
}

export async function answerCallback(callbackId: string, text?: string): Promise<void> {
  await tg('answerCallbackQuery', {
    callback_query_id: callbackId,
    text,
  });
}

/** Убирает сообщение с паролем из личного чата, если Telegram разрешает удаление. */
export async function deleteMessage(chatId: number, messageId: number): Promise<boolean> {
  return (await tg('deleteMessage', { chat_id: chatId, message_id: messageId }, 10_000)) === true;
}

export async function setWebhook(url: string): Promise<{ ok: boolean; description: string }> {
  const token = getBotToken();
  const payload: Record<string, unknown> = {
    url,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  };

  const secret = getWebhookSecret();
  if (secret) {
    payload.secret_token = secret;
  }

  const response = await fetch(`${TELEGRAM_API}/bot${token}/setWebhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });

  const data = (await response.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  return {
    ok: Boolean(data.ok),
    description: data.description || (data.ok ? 'Webhook установлен' : 'Не удалось установить webhook'),
  };
}

/** Сравнение за одинаковое время: по скорости ответа секрет подобрать нельзя. */
export function safeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }

  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }

  return diff === 0;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
