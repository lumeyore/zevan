import { Globe } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';

export type MarketSourceBrand =
  | 'ms'
  | 'tencent'
  | 'cf'
  | 'vercel'
  | 'registry'
  | 'clawhub'
  | 'cocoloop'
  | 'skill0'
  | 'custom';

export interface MarketSourceIconProps {
  sourceId?: string;
  url?: string;
  homepage?: string;
  className?: string;
}

const DOMAIN_BRANDS: ReadonlyArray<readonly [string, Exclude<MarketSourceBrand, 'custom'>]> = [
  ['modelscope.cn', 'ms'],
  ['skillhub.cn', 'tencent'],
  ['skillhub.tencent.com', 'tencent'],
  ['cloudflare.com', 'cf'],
  ['vercel.com', 'vercel'],
  ['modelcontextprotocol.io', 'registry'],
  ['clawhub-mirror.com', 'clawhub'],
  ['clawhub.ai', 'clawhub'],
  ['cocoloop.cn', 'cocoloop'],
  ['skill0.io', 'skill0'],
];

const ID_BRANDS: Readonly<Record<string, Exclude<MarketSourceBrand, 'custom'>>> = {
  ms: 'ms',
  tencent: 'tencent',
  cf: 'cf',
  vercel: 'vercel',
  registry: 'registry',
  clawhub: 'clawhub',
  cocoloop: 'cocoloop',
  skill0: 'skill0',
};

/** Extract lowercase hostname from a URL string when parseable */
function extractHost(raw?: string): string {
  if (!raw?.trim()) return '';
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Check whether a hostname matches a brand domain or any of its subdomains */
function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Resolve the official or built-in market brand from source id and URLs */
export function resolveMarketSourceBrand(
  sourceId?: string,
  url?: string,
  homepage?: string,
): MarketSourceBrand {
  const normalizedId = sourceId?.trim().toLowerCase() ?? '';
  if (normalizedId in ID_BRANDS) return ID_BRANDS[normalizedId];

  const hosts = [extractHost(homepage), extractHost(url)].filter(Boolean);
  for (const host of hosts) {
    for (const [domain, brand] of DOMAIN_BRANDS) {
      if (hostMatches(host, domain)) return brand;
    }
  }
  return 'custom';
}

/** Brand vector mark for built-in and custom market sources */
export function MarketSourceIcon({ sourceId, url, homepage, className }: MarketSourceIconProps) {
  const brand = resolveMarketSourceBrand(sourceId, url, homepage);
  const cls = cn('size-4 shrink-0', className);

  switch (brand) {
    case 'ms':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-market-brand="ms"
          className={cls}
        >
          <path d="M0 7.967h2.667v2.667H0zM8 10.633h2.667V13.3H8z" fill="#36CED0" />
          <path
            d="M0 10.633h2.667V13.3H0zM2.667 13.3h2.666v2.667H8v2.666H2.667V13.3zM2.667 5.3H8v2.667H5.333v2.666H2.667V5.3zM10.667 13.3h2.667v2.667h-2.667z"
            fill="#624AFF"
          />
          <path d="M24 7.967h-2.667v2.667H24zM16 10.633h-2.667V13.3H16z" fill="#36CED0" />
          <path
            d="M24 10.633h-2.667V13.3H24zM21.333 13.3h-2.666v2.667H16v2.666h5.333V13.3zM21.333 5.3H16v2.667h2.667v2.666h2.666V5.3z"
            fill="#624AFF"
          />
        </svg>
      );
    case 'tencent':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-market-brand="tencent"
          className={cls}
        >
          <path
            d="M20.0483 17.1416C19.6945 17.4914 18.987 18.0161 17.7488 18.0161C17.2182 18.0161 16.5991 18.0161 16.3338 18.0161C15.98 18.0161 13.3268 18.0161 10.143 18.0161C12.4424 15.8298 14.3881 13.9932 14.565 13.8183C14.7419 13.6434 15.1841 13.2061 15.6263 12.8563C16.5107 12.0692 17.2182 11.9817 17.8373 11.9817C18.7217 11.9817 19.4292 12.3316 20.0483 12.8563C21.2864 13.9932 21.2864 16.0047 20.0483 17.1416ZM21.5518 11.457C20.6674 10.495 19.3408 9.88281 17.9257 9.88281C16.6875 9.88281 15.6263 10.3201 14.6534 11.0197C14.2997 11.3695 13.769 11.7194 13.3268 12.2441C12.9731 12.5939 5.36719 19.9401 5.36719 19.9401C5.80939 20.0276 6.34003 20.0276 6.78223 20.0276C7.22443 20.0276 16.0685 20.0276 16.4222 20.0276C17.1298 20.0276 17.6604 20.0276 18.191 19.9401C19.3408 19.8527 20.4905 19.4154 21.4633 18.5409C23.4975 16.6168 23.4975 13.381 21.5518 11.457Z"
            fill="#00A3FF"
          />
          <path
            d="M9.1701 10.9323C8.19726 10.2326 7.22442 9.88281 6.07469 9.88281C4.65965 9.88281 3.33304 10.495 2.44864 11.457C0.502952 13.4685 0.502952 16.6168 2.53708 18.6283C3.42148 19.4154 4.30589 19.8527 5.36717 19.9401L7.4013 18.0161C7.04754 18.0161 6.60533 18.0161 6.25157 18.0161C5.10185 17.9287 4.39433 17.5789 3.95212 17.1416C2.71396 15.9172 2.71396 13.9932 3.86368 12.7688C4.48277 12.1566 5.19029 11.8943 6.07469 11.8943C6.60533 11.8943 7.4013 11.9817 8.19726 12.7688C8.55102 13.1186 9.52386 13.8183 9.87763 14.1681H9.96607L11.2927 12.8563V12.7688C10.6736 12.1566 9.70075 11.3695 9.1701 10.9323Z"
            fill="#00C8DC"
          />
          <path
            d="M18.4564 8.74536C17.4836 6.12171 14.9188 4.28516 12.0003 4.28516C8.5511 4.28516 5.80945 6.82135 5.27881 9.96973C5.54413 9.96973 5.80945 9.88228 6.16321 9.88228C6.51697 9.88228 6.95917 9.96973 7.31294 9.96973C7.75514 7.78336 9.70082 6.20917 12.0003 6.20917C13.946 6.20917 15.6263 7.34608 16.4223 9.00773C16.4223 9.00773 16.5107 9.09518 16.5107 9.00773C17.1298 8.92027 17.8373 8.74536 18.4564 8.74536C18.4564 8.83282 18.4564 8.83282 18.4564 8.74536Z"
            fill="#006EFF"
          />
        </svg>
      );
    case 'cf':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-market-brand="cf"
          className={cls}
        >
          <path
            d="M16.493 17.4c.135-.52.08-.983-.161-1.338-.215-.328-.592-.519-1.05-.519l-8.663-.109a.148.148 0 01-.135-.082c-.027-.054-.027-.109-.027-.163.027-.082.108-.164.189-.164l8.744-.11c1.05-.054 2.153-.9 2.556-1.937l.511-1.31c.027-.055.027-.11.027-.164C17.92 8.91 15.66 7 12.942 7c-2.503 0-4.628 1.638-5.381 3.903a2.432 2.432 0 00-1.803-.491c-1.21.109-2.153 1.092-2.287 2.32-.027.328 0 .628.054.9C1.56 13.688 0 15.326 0 17.319c0 .19.027.355.027.545 0 .082.08.137.161.137h15.983c.08 0 .188-.055.215-.164l.107-.437"
            fill="#F38020"
          />
          <path
            d="M19.238 11.75h-.242c-.054 0-.108.054-.135.109l-.35 1.2c-.134.52-.08.983.162 1.338.215.328.592.518 1.05.518l1.855.11c.054 0 .108.027.135.082.027.054.027.109.027.163-.027.082-.108.164-.188.164l-1.91.11c-1.05.054-2.153.9-2.557 1.937l-.134.355c-.027.055.026.137.107.137h6.592c.081 0 .162-.055.162-.137.107-.41.188-.846.188-1.31-.027-2.62-2.153-4.777-4.762-4.777"
            fill="#FCAD32"
          />
        </svg>
      );
    case 'vercel':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="currentColor"
          fillRule="evenodd"
          aria-hidden="true"
          focusable="false"
          data-market-brand="vercel"
          className={cls}
        >
          <path d="M12 2L23 21H1L12 2z" />
        </svg>
      );
    case 'registry':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="currentColor"
          fillRule="evenodd"
          aria-hidden="true"
          focusable="false"
          data-market-brand="registry"
          className={cls}
        >
          <path d="M15.688 2.343a2.588 2.588 0 00-3.61 0l-9.626 9.44a.863.863 0 01-1.203 0 .823.823 0 010-1.18l9.626-9.44a4.313 4.313 0 016.016 0 4.116 4.116 0 011.204 3.54 4.3 4.3 0 013.609 1.18l.05.05a4.115 4.115 0 010 5.9l-8.706 8.537a.274.274 0 000 .393l1.788 1.754a.823.823 0 010 1.18.863.863 0 01-1.203 0l-1.788-1.753a1.92 1.92 0 010-2.754l8.706-8.538a2.47 2.47 0 000-3.54l-.05-.049a2.588 2.588 0 00-3.607-.003l-7.172 7.034-.002.002-.098.097a.863.863 0 01-1.204 0 .823.823 0 010-1.18l7.273-7.133a2.47 2.47 0 00-.003-3.537z" />
          <path d="M14.485 4.703a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a4.115 4.115 0 000 5.9 4.314 4.314 0 006.016 0l7.12-6.982a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a2.588 2.588 0 01-3.61 0 2.47 2.47 0 010-3.54l7.12-6.982z" />
        </svg>
      );
    case 'clawhub':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-market-brand="clawhub"
          className={cls}
        >
          <path
            d="M8.5 4.5C5.2 6.4 3.5 9.2 3.5 12c0 2.8 1.7 5.6 5 7.5"
            stroke="#E5484D"
            strokeWidth="2.3"
            strokeLinecap="round"
          />
          <path
            d="M15.5 4.5c3.3 1.9 5 4.7 5 7.5 0 2.8-1.7 5.6-5 7.5"
            stroke="#E5484D"
            strokeWidth="2.3"
            strokeLinecap="round"
          />
          <circle cx="12" cy="12" r="2.75" fill="#E5484D" />
          <circle cx="9.2" cy="7.4" r="1.35" fill="#E5484D" />
          <circle cx="14.8" cy="7.4" r="1.35" fill="#E5484D" />
        </svg>
      );
    case 'cocoloop':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-market-brand="cocoloop"
          className={cls}
        >
          <path
            d="M12 2.75L4.5 5.8v5.55c0 4.65 3.15 8.85 7.5 10.15 4.35-1.3 7.5-5.5 7.5-10.15V5.8L12 2.75z"
            stroke="#0EA5A4"
            strokeWidth="2.1"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="11.5" r="3.1" stroke="#0EA5A4" strokeWidth="2.1" />
        </svg>
      );
    case 'skill0':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-market-brand="skill0"
          className={cls}
        >
          <rect
            x="5.5"
            y="3.5"
            width="13"
            height="17"
            rx="6.5"
            stroke="#4F46E5"
            strokeWidth="2.4"
          />
          <path d="M9.2 14.8L14.8 9.2" stroke="#4F46E5" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    default:
      return (
        <Globe
          aria-hidden="true"
          data-market-brand="custom"
          className={cn('size-4 shrink-0 text-muted-foreground', className)}
        />
      );
  }
}
