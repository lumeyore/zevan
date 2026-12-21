import type React from 'react';
import type { ThemeMode } from '@/lib/theme';

export interface SidebarDualIconProps {
  active?: boolean;
  className?: string;
}

const OUTLINE_PROPS = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.95,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

const COMPANION_PROPS = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.9,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

function renderDualSvg(
  id: string,
  active: boolean,
  className: string | undefined,
  solid: React.ReactNode,
  outline: React.ReactNode,
) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      data-sidebar-icon={id}
      data-icon-state={active ? 'solid' : 'outline'}
      className={className}
      {...(active ? { fill: 'currentColor' } : OUTLINE_PROPS)}
    >
      {active ? solid : outline}
    </svg>
  );
}

/** Renders the dual-state compass overview icon (1.95px outline when idle, solid with cutout needle when active) */
export function SidebarOverviewIcon({ active = false, className }: SidebarDualIconProps) {
  return renderDualSvg(
    'overview',
    active,
    className,
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M12 2.8a9.2 9.2 0 1 0 0 18.4 9.2 9.2 0 0 0 0-18.4Zm4.2 5L13.8 13.8 7.8 16.2l2.4-6 6-2.4Z"
    />,
    <>
      <circle cx="12" cy="12" r="8.5" />
      <polygon
        points="15.8 8.2 13.7 13.7 8.2 15.8 10.3 10.3 15.8 8.2"
        fill="currentColor"
        stroke="none"
      />
    </>,
  );
}

/** Renders the dual-state layered MCP service stack icon */
export function SidebarMcpIcon({ active = false, className }: SidebarDualIconProps) {
  return renderDualSvg(
    'mcp',
    active,
    className,
    <>
      <path d="M11.3 2.8a1.4 1.4 0 0 1 1.4 0l7.9 4.4a.9.9 0 0 1 0 1.6l-7.9 4.4a1.4 1.4 0 0 1-1.4 0L3.4 8.8a.9.9 0 0 1 0-1.6l7.9-4.4Z" />
      <path
        opacity="0.85"
        d="M3.4 11.7a1 1 0 0 1 1.3-.4L12 15.2l7.3-3.9a1 1 0 1 1 .9 1.8l-7.7 4.2a1.1 1.1 0 0 1-1 0l-7.7-4.2a1 1 0 0 1-.4-1.4Z"
      />
      <path
        opacity="0.65"
        d="M3.4 15.7a1 1 0 0 1 1.3-.4L12 19.2l7.3-3.9a1 1 0 1 1 .9 1.8l-7.7 4.2a1.1 1.1 0 0 1-1 0l-7.7-4.2a1 1 0 0 1-.4-1.4Z"
      />
    </>,
    <>
      <path d="m12 3.5 8.5 4.7-8.5 4.7-8.5-4.7L12 3.5Z" />
      <path d="m3.5 12.6 8.5 4.7 8.5-4.7" />
      <path d="m3.5 16.6 8.5 4.7 8.5-4.7" />
    </>,
  );
}

/** Renders the dual-state rounded bolt skills icon */
export function SidebarSkillsIcon({ active = false, className }: SidebarDualIconProps) {
  return renderDualSvg(
    'skills',
    active,
    className,
    <path d="M13.6 2.5a.9.9 0 0 0-1.6-.5L4.6 12.2a1 1 0 0 0 .8 1.6h5.1l-.9 7.6a.9.9 0 0 0 1.6.6l7.4-10.2a1 1 0 0 0-.8-1.6h-5.1l.9-7.7Z" />,
    <path d="M13 3.2 5.4 13h5.7l-.8 7.8L18.6 11h-5.7l.1-7.8Z" />,
  );
}

/** Renders the dual-state rounded workspace folder projects icon */
export function SidebarProjectsIcon({ active = false, className }: SidebarDualIconProps) {
  return renderDualSvg(
    'projects',
    active,
    className,
    <path d="M3 7a2.5 2.5 0 0 1 2.5-2.5h3.9c.8 0 1.6.4 2 1l.9 1.2c.4.5 1 .8 1.6.8h4.6A2.5 2.5 0 0 1 21 10v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 18V7Z" />,
    <path d="M3.5 7.2A2.2 2.2 0 0 1 5.7 5h3.8c.7 0 1.3.3 1.7.9l1 1.3c.4.5 1 .8 1.6.8h4.5a2.2 2.2 0 0 1 2.2 2.2v7.6a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2V7.2Z" />,
  );
}

/** Renders the dual-state AI client plug connection icon */
export function SidebarClientsIcon({ active = false, className }: SidebarDualIconProps) {
  return renderDualSvg(
    'clients',
    active,
    className,
    <>
      <rect x="8" y="2.8" width="2.2" height="5" rx="1.1" />
      <rect x="13.8" y="2.8" width="2.2" height="5" rx="1.1" />
      <path d="M5.5 7.4h13v4a6.5 6.5 0 0 1-5.4 6.4v2.7a1.1 1.1 0 1 1-2.2 0v-2.7a6.5 6.5 0 0 1-5.4-6.4v-4Z" />
    </>,
    <path d="M9 3.5v4.5M15 3.5v4.5M6 8h12v3.5a6 6 0 0 1-12 0V8ZM12 17.5V21" />,
  );
}

/** Renders the dual-state activity pulse terminal logs icon */
export function SidebarLogsIcon({ active = false, className }: SidebarDualIconProps) {
  return renderDualSvg(
    'logs',
    active,
    className,
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M6.2 3.8h11.6a3 3 0 0 1 3 3v10.4a3 3 0 0 1-3 3H6.2a3 3 0 0 1-3-3V6.8a3 3 0 0 1 3-3Zm5.2 4.3a1 1 0 0 0-1.8.1L8.5 11H7a1 1 0 1 0 0 2h2.2a1 1 0 0 0 .9-.6l.5-1.1 1.4 4.1a1 1 0 0 0 1.8.1l1.2-2.5H17a1 1 0 1 0 0-2h-2.6a1 1 0 0 0-.9.6l-.4.9-1.7-4.4Z"
    />,
    <>
      <rect x="3.5" y="4.2" width="17" height="15.6" rx="2.8" />
      <path d="m7.2 12.2 2.2 0 1.6-3.4 2.2 6.4 1.6-3 2 0" />
    </>,
  );
}

/** Renders the dual-state rounded gear settings icon */
export function SidebarSettingsIcon({ active = false, className }: SidebarDualIconProps) {
  return renderDualSvg(
    'settings',
    active,
    className,
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M10.1 2.4c.5-.6 3.3-.6 3.8 0l.6 1.8a7.8 7.8 0 0 1 1.9.8l1.7-.9c.7-.2 2.7 1.8 2.5 2.5l-.9 1.7c.3.6.6 1.2.8 1.9l1.8.6c.6.5.6 3.3 0 3.8l-1.8.6a7.8 7.8 0 0 1-.8 1.9l.9 1.7c.2.7-1.8 2.7-2.5 2.5l-1.7-.9c-.6.3-1.2.6-1.9.8l-.6 1.8c-.5.6-3.3.6-3.8 0l-.6-1.8a7.8 7.8 0 0 1-1.9-.8l-1.7.9c-.7.2-2.7-1.8-2.5-2.5l.9-1.7a7.8 7.8 0 0 1-.8-1.9l-1.8-.6c-.6-.5-.6-3.3 0-3.8l1.8-.6c.2-.7.5-1.3.8-1.9l-.9-1.7c-.2-.7 1.8-2.7 2.5-2.5l1.7.9c.6-.3 1.2-.6 1.9-.8l.6-1.8ZM12 8.7a3.3 3.3 0 1 0 0 6.6 3.3 3.3 0 0 0 0-6.6Z"
    />,
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </>,
  );
}

/** Renders the sidebar search magnifier matched to the 1.9px visual stroke weight */
export function SidebarSearchIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className} {...COMPANION_PROPS}>
      <circle cx="10.8" cy="10.8" r="6.8" />
      <path d="m16 16 4.2 4.2" />
    </svg>
  );
}

/** Renders the collapsed sidebar memory monitor chip icon with harmonized 1.9px weight */
export function SidebarMemoryIcon({ active = false, className }: SidebarDualIconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      {...(active ? { fill: 'currentColor' } : COMPANION_PROPS)}
    >
      {active ? (
        <path d="M9 2.5a1 1 0 0 1 1 1V5h4V3.5a1 1 0 1 1 2 0V5h.5A2.5 2.5 0 0 1 19 7.5V8h1.5a1 1 0 1 1 0 2H19v4h1.5a1 1 0 1 1 0 2H19v.5a2.5 2.5 0 0 1-2.5 2.5H16v1.5a1 1 0 1 1-2 0V19h-4v1.5a1 1 0 1 1-2 0V19h-.5A2.5 2.5 0 0 1 5 16.5V16H3.5a1 1 0 1 1 0-2H5v-4H3.5a1 1 0 1 1 0-2H5v-.5A2.5 2.5 0 0 1 7.5 5H8V3.5a1 1 0 0 1 1-1Zm.8 7a.8.8 0 0 0-.8.8v3.4c0 .44.36.8.8.8h4.4a.8.8 0 0 0 .8-.8v-3.4a.8.8 0 0 0-.8-.8H9.8Z" />
      ) : (
        <>
          <rect x="5.5" y="5.5" width="13" height="13" rx="2.4" />
          <rect x="9.5" y="9.5" width="5" height="5" rx="0.9" />
          <path d="M9.5 3v2.5M14.5 3v2.5M9.5 18.5V21M14.5 18.5V21M3 9.5h2.5M3 14.5h2.5M18.5 9.5H21M18.5 14.5H21" />
        </>
      )}
    </svg>
  );
}

/** Renders the sidebar footer theme mode icon (light sun / dark moon / system monitor) at 1.9px weight */
export function SidebarThemeIcon({ mode, className }: { mode: ThemeMode; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className} {...COMPANION_PROPS}>
      {mode === 'light' ? (
        <>
          <circle cx="12" cy="12" r="4.2" />
          <path d="M12 2.8v2.1M12 19.1v2.1M4.9 4.9l1.5 1.5M17.6 17.6l1.5 1.5M2.8 12h2.1M19.1 12h2.1M4.9 19.1l1.5-1.5M17.6 6.4l1.5-1.5" />
        </>
      ) : mode === 'dark' ? (
        <path d="M20.2 14.8A8.3 8.3 0 0 1 9.2 3.8a8.5 8.5 0 1 0 11 11Z" />
      ) : (
        <>
          <rect x="3.5" y="4.2" width="17" height="12" rx="2.4" />
          <path d="M8.5 19.8h7M12 16.2v3.6" />
        </>
      )}
    </svg>
  );
}

/** Renders the browser-only admin token key icon at harmonized 1.9px stroke weight */
export function SidebarAdminTokenIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className} {...COMPANION_PROPS}>
      <circle cx="8.5" cy="15.5" r="4" />
      <path d="m11.4 12.6 8.2-8.2M16.5 7.5l2.5 2.5M14 10l2 2" />
    </svg>
  );
}
