import type { AnimatedToastStackMessages } from '@/components/motion/animated-toast-stack';
import type { StatefulButtonMessages } from '@/components/motion/button/stateful';
import type { CommandPaletteMessages } from '@/components/motion/command-palette';
import type { ContextMenuMessages } from '@/components/motion/context-menu';
import type { CopyButtonMessages } from '@/components/motion/copy-button';
import type { DrawerMessages } from '@/components/motion/drawer';
import type { TabsMessages } from '@/components/motion/tabs';
import type { enCalls } from '@/locales/en/calls';
import type { enCommon } from '@/locales/en/common';
import type { enIcons } from '@/locales/en/icons';
import type { enImport } from '@/locales/en/import';
import type { enOverview } from '@/locales/en/overview';
import type { enProjects } from '@/locales/en/projects';
import type { enSettings } from '@/locales/en/settings';
import type { enSkills } from '@/locales/en/skills';
import type { enTokens } from '@/locales/en/tokens';
import type { enUpstreams } from '@/locales/en/upstreams';
import type { enUpstreamsForm } from '@/locales/en/upstreams-form';
import type { McpV3Messages } from '@/locales/v3/mcp-redesign';
import type { OverviewV3Messages } from '@/locales/v3/overview-stats';
import type { SettingsV3Key } from '@/locales/v3/settings-cli-backup';

export type CallsMessages = Record<keyof typeof enCalls, string>;
export type CommonMessages = Record<keyof typeof enCommon, string>;
export type IconsMessages = Record<keyof typeof enIcons, string>;
export type ImportMessages = Record<keyof typeof enImport, string>;
export type OverviewMessages = Record<keyof typeof enOverview, string>;
export type ProjectsMessages = Record<keyof typeof enProjects, string>;
export type SettingsMessages = Record<keyof typeof enSettings, string>;
export type SkillsMessages = Record<keyof typeof enSkills, string>;
export type TokensMessages = Record<keyof typeof enTokens, string>;
export type UpstreamsMessages = Record<keyof typeof enUpstreams, string>;
export type UpstreamsFormMessages = Record<keyof typeof enUpstreamsForm, string>;

export type AppMessages = CallsMessages &
  CommonMessages &
  IconsMessages &
  ImportMessages &
  OverviewMessages &
  ProjectsMessages &
  SettingsMessages &
  SkillsMessages &
  TokensMessages &
  UpstreamsMessages &
  UpstreamsFormMessages;
export type MessageKey = keyof AppMessages;

export interface MotionLocaleMessages {
  statefulButton: StatefulButtonMessages;
  animatedToastStack: AnimatedToastStackMessages;
  commandPalette: CommandPaletteMessages;
  contextMenu: ContextMenuMessages;
  CopyButton: CopyButtonMessages;
  drawer: DrawerMessages;
  tabs: TabsMessages;
}

export interface LocaleBundle {
  settingsV3?: Record<SettingsV3Key, string>;
  mcpV3?: McpV3Messages;
  overviewV3?: OverviewV3Messages;
  messages: AppMessages;
  motion: MotionLocaleMessages;
}
