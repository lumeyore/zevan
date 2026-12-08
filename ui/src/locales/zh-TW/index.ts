import type { LocaleBundle } from '@/locales/types';
import { zhTWCalls } from '@/locales/zh-TW/calls';
import { zhTwCommon, zhTwMotion } from '@/locales/zh-TW/common';
import { zhTwIcons } from '@/locales/zh-TW/icons';
import { zhTWImport } from '@/locales/zh-TW/import';
import { zhTwOverview } from '@/locales/zh-TW/overview';
import { zhTWProjects } from '@/locales/zh-TW/projects';
import { zhTwSettings } from '@/locales/zh-TW/settings';
import { zhTWTokens } from '@/locales/zh-TW/tokens';
import { zhTWUpstreams } from '@/locales/zh-TW/upstreams';
import { zhTWUpstreamsForm } from '@/locales/zh-TW/upstreams-form';

const zhTwBundle: LocaleBundle = {
  messages: {
    ...zhTWCalls,
    ...zhTwCommon,
    ...zhTwIcons,
    ...zhTWImport,
    ...zhTwOverview,
    ...zhTWProjects,
    ...zhTwSettings,
    ...zhTWTokens,
    ...zhTWUpstreams,
    ...zhTWUpstreamsForm,
  },
  motion: zhTwMotion,
};

export default zhTwBundle;
