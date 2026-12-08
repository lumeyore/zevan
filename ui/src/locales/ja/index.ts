import { jaCalls } from '@/locales/ja/calls';
import { jaCommon, jaMotion } from '@/locales/ja/common';
import { jaIcons } from '@/locales/ja/icons';
import { jaImport } from '@/locales/ja/import';
import { jaOverview } from '@/locales/ja/overview';
import { jaProjects } from '@/locales/ja/projects';
import { jaSettings } from '@/locales/ja/settings';
import { jaTokens } from '@/locales/ja/tokens';
import { jaUpstreams } from '@/locales/ja/upstreams';
import { jaUpstreamsForm } from '@/locales/ja/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

const jaBundle: LocaleBundle = {
  messages: {
    ...jaCalls,
    ...jaCommon,
    ...jaIcons,
    ...jaImport,
    ...jaOverview,
    ...jaProjects,
    ...jaSettings,
    ...jaTokens,
    ...jaUpstreams,
    ...jaUpstreamsForm,
  },
  motion: jaMotion,
};

export default jaBundle;
