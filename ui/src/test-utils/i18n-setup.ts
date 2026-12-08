import { afterEach } from 'vitest';
import { resetLocaleStoreForTests, setDefaultLocaleForTests } from '@/lib/locale-store';
import { enBundle } from '@/locales/en';
import { registerLocaleBundle, resetLocaleLoaderForTests } from '@/locales/loader';
import zhCnBundle from '@/locales/zh-CN';

// Deterministic default locale for existing test suites without leaking dictionaries into prod entry.
registerLocaleBundle('en', enBundle);
registerLocaleBundle('zh-CN', zhCnBundle);
setDefaultLocaleForTests('zh-CN', zhCnBundle);

afterEach(() => {
  resetLocaleLoaderForTests();
  registerLocaleBundle('en', enBundle);
  registerLocaleBundle('zh-CN', zhCnBundle);
  resetLocaleStoreForTests('zh-CN');
});
