import { deCalls } from '@/locales/de/calls';
import { deCommon, deMotion } from '@/locales/de/common';
import { deIcons } from '@/locales/de/icons';
import { deImport } from '@/locales/de/import';
import { deOverview } from '@/locales/de/overview';
import { deProjects } from '@/locales/de/projects';
import { deSettings } from '@/locales/de/settings';
import { deTokens } from '@/locales/de/tokens';
import { deUpstreams } from '@/locales/de/upstreams';
import { deUpstreamsForm } from '@/locales/de/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

const deBundle: LocaleBundle = {
  messages: {
    ...deCalls,
    ...deCommon,
    ...deIcons,
    ...deImport,
    ...deOverview,
    ...deProjects,
    ...deSettings,
    ...deTokens,
    ...deUpstreams,
    ...deUpstreamsForm,
  },
  motion: deMotion,
};

export default deBundle;
