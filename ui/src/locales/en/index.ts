import { enCalls } from '@/locales/en/calls';
import { enCommon, enMotion } from '@/locales/en/common';
import { enIcons } from '@/locales/en/icons';
import { enImport } from '@/locales/en/import';
import { enOverview } from '@/locales/en/overview';
import { enProjects } from '@/locales/en/projects';
import { enSettings } from '@/locales/en/settings';
import { enTokens } from '@/locales/en/tokens';
import { enUpstreams } from '@/locales/en/upstreams';
import { enUpstreamsForm } from '@/locales/en/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

export const enBundle: LocaleBundle = {
  messages: {
    ...enCalls,
    ...enCommon,
    ...enIcons,
    ...enImport,
    ...enOverview,
    ...enProjects,
    ...enSettings,
    ...enTokens,
    ...enUpstreams,
    ...enUpstreamsForm,
  },
  motion: enMotion,
};

export default enBundle;
