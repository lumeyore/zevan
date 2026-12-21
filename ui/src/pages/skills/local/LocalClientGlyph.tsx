import { ClientIcon } from '@/components/client-icon';
import { UniversalDirIcon } from '@/components/skills';
import { resolveClientIconId } from '@/lib/format';
import { buildNodeMonogram } from '@/lib/palette';
import type { ClientInstalledViewDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import { isSharedSkillTarget } from './local-skills-helpers';

export interface LocalClientGlyphProps {
  client: Pick<ClientInstalledViewDto, 'targetKind' | 'targetId' | 'iconId' | 'displayName'>;
  size?: 16 | 18;
  className?: string;
}

/** Renders the bare Universal Dir prism mark or an AI client icon/monogram glyph */
export function LocalClientGlyph({ client, size = 16, className }: LocalClientGlyphProps) {
  const sizeCls = size === 18 ? 'size-[18px]' : 'size-4';
  if (isSharedSkillTarget(client)) {
    return (
      <span
        aria-hidden="true"
        data-shared-glyph="universal-dir"
        className={cn(
          sizeCls,
          'inline-flex shrink-0 items-center justify-center text-foreground',
          className,
        )}
      >
        <UniversalDirIcon size={size} className="shrink-0 text-foreground" />
      </span>
    );
  }
  const iconId = resolveClientIconId(client.iconId || client.targetId, client.displayName);
  if (iconId) {
    return <ClientIcon id={iconId} className={cn(sizeCls, 'shrink-0', className)} />;
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        sizeCls,
        'inline-flex shrink-0 items-center justify-center rounded-[4px] bg-secondary text-[0.5625rem] font-semibold leading-none text-ink-2 select-none',
        className,
      )}
    >
      {buildNodeMonogram(client.displayName)}
    </span>
  );
}
