import { jaCalls } from '@/locales/ja/calls';
import { jaCommon, jaMotion } from '@/locales/ja/common';
import { jaIcons } from '@/locales/ja/icons';
import { jaImport } from '@/locales/ja/import';
import { jaMcpV3 } from '@/locales/ja/mcp-v3';
import { jaOverview } from '@/locales/ja/overview';
import { jaOverviewV3 } from '@/locales/ja/overview-v3';
import { jaProjects } from '@/locales/ja/projects';
import { jaSettings } from '@/locales/ja/settings';
import { jaSettingsV3 } from '@/locales/ja/settings-v3';
import { jaSkills } from '@/locales/ja/skills';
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
    ...jaSkills,
    ...jaTokens,
    ...jaUpstreams,
    ...jaUpstreamsForm,
  },
  settingsV3: jaSettingsV3,
  mcpV3: jaMcpV3,
  overviewV3: jaOverviewV3,
  motion: jaMotion,
};

export default jaBundle;
