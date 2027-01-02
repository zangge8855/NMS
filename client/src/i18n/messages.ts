export const DEFAULT_LOCALE = 'zh-CN';
export const VALID_LOCALES = ['zh-CN', 'en-US'];

const messages: Record<string, any> = {};

const localeLoadPromises: Partial<Record<string, Promise<void>>> = {};

export function registerLocaleMessages(locale: string, dictionary: Record<string, any>): void {
  if (!locale || !dictionary || typeof dictionary !== 'object') return;
  messages[locale] = dictionary;
}

export function isLocaleLoaded(locale?: string | null): boolean {
  const language = (locale && VALID_LOCALES.includes(locale)) ? locale : DEFAULT_LOCALE;
  return Boolean(messages[language]);
}

export async function ensureLocaleLoaded(locale?: string | null): Promise<void> {
  const language = (locale && VALID_LOCALES.includes(locale)) ? locale : DEFAULT_LOCALE;
  if (messages[language]) return;
  if (!localeLoadPromises[language]) {
    const loader = language === 'en-US'
      ? () => import('./messages.en')
      : () => import('./messages.zh');
    localeLoadPromises[language] = loader()
      .then((mod) => {
        messages[language] = mod.default;
      })
      .catch((err) => {
        delete localeLoadPromises[language];
        throw err;
      });
  }
  await localeLoadPromises[language];
}

function walkMessageTree(tree: any, path: string): any {
  return String(path || '')
    .split('.')
    .filter(Boolean)
    .reduce((acc, key) => (acc && typeof acc === 'object' ? acc[key] : undefined), tree);
}

export function interpolateMessage(value: any, params: Record<string, any> = {}): string {
  const template = String(value || '');
  return Object.entries(params).reduce(
    (output, [key, replacement]) => output.replaceAll(`{${key}}`, String(replacement ?? '')),
    template
  );
}

export function getLocaleMessage(locale?: string | null, path?: string | null, params: Record<string, any> = {}): string {
  const language = (locale && VALID_LOCALES.includes(locale)) ? locale : DEFAULT_LOCALE;
  const localized = walkMessageTree(messages[language], path || '');
  const fallback = walkMessageTree(messages[DEFAULT_LOCALE], path || '');
  const picked = localized ?? fallback ?? '';
  return interpolateMessage(picked, params);
}

export function getLocaleMessageObject(locale?: string | null, path?: string | null): Record<string, any> {
  const language = (locale && VALID_LOCALES.includes(locale)) ? locale : DEFAULT_LOCALE;
  const localized = walkMessageTree(messages[language], path || '');
  const fallback = walkMessageTree(messages[DEFAULT_LOCALE], path || '');
  const picked = localized ?? fallback;
  return picked && typeof picked === 'object' && !Array.isArray(picked) ? picked : {};
}

export default messages;
