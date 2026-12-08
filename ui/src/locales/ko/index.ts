import { koCalls } from '@/locales/ko/calls';
import { koCommon, koMotion } from '@/locales/ko/common';
import { koIcons } from '@/locales/ko/icons';
import { koImport } from '@/locales/ko/import';
import { koOverview } from '@/locales/ko/overview';
import { koProjects } from '@/locales/ko/projects';
import { koSettings } from '@/locales/ko/settings';
import { koTokens } from '@/locales/ko/tokens';
import { koUpstreams } from '@/locales/ko/upstreams';
import { koUpstreamsForm } from '@/locales/ko/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

const koBundle: LocaleBundle = {
  messages: {
    ...koCalls,
    ...koCommon,
    ...koIcons,
    ...koImport,
    ...koOverview,
    ...koProjects,
    ...koSettings,
    ...koTokens,
    ...koUpstreams,
    ...koUpstreamsForm,
  },
  motion: koMotion,
};

export default koBundle;
