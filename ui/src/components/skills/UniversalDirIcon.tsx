export interface UniversalDirIconProps {
  size?: number;
  className?: string;
}

interface PrismFacetSpec {
  id: 'north' | 'west' | 'east' | 'south';
  path: string;
  opacity?: number;
}

const UNIVERSAL_PRISM_FACETS: readonly PrismFacetSpec[] = [
  {
    id: 'north',
    path: 'M12 2.2l4.1 4.1-4.1 4.1-4.1-4.1L12 2.2Z',
  },
  {
    id: 'west',
    path: 'M2.2 12l4.1-4.1 4.1 4.1-4.1 4.1L2.2 12Z',
    opacity: 0.82,
  },
  {
    id: 'east',
    path: 'M13.6 12l4.1-4.1 4.1 4.1-4.1 4.1-4.1-4.1Z',
    opacity: 0.82,
  },
  {
    id: 'south',
    path: 'M12 13.6l4.1 4.1-4.1 4.1-4.1-4.1 4.1-4.1Z',
    opacity: 0.58,
  },
];

/** Four-diamond hub prism mark representing the Universal Skills Directory */
export function UniversalDirIcon({ size = 16, className = '' }: UniversalDirIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      {UNIVERSAL_PRISM_FACETS.map((facet) => (
        <path key={facet.id} d={facet.path} fill="currentColor" fillOpacity={facet.opacity} />
      ))}
    </svg>
  );
}
