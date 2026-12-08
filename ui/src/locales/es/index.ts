import { esCalls } from '@/locales/es/calls';
import { esCommon, esMotion } from '@/locales/es/common';
import { esIcons } from '@/locales/es/icons';
import { esImport } from '@/locales/es/import';
import { esOverview } from '@/locales/es/overview';
import { esProjects } from '@/locales/es/projects';
import { esSettings } from '@/locales/es/settings';
import { esTokens } from '@/locales/es/tokens';
import { esUpstreams } from '@/locales/es/upstreams';
import { esUpstreamsForm } from '@/locales/es/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

const esBundle: LocaleBundle = {
  messages: {
    ...esCalls,
    ...esCommon,
    ...esIcons,
    ...esImport,
    ...esOverview,
    ...esProjects,
    ...esSettings,
    ...esTokens,
    ...esUpstreams,
    ...esUpstreamsForm,
  },
  motion: esMotion,
};

export default esBundle;
