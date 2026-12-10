import { PushPin } from '@phosphor-icons/react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { getSettings } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { formatPinToolId, togglePinnedToolList, updatePinnedTools } from '@/lib/pinned-tools-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

const LazyPinToolsDialog = lazy(() =>
  import('@/components/pin-tools-dialog').then((m) => ({ default: m.PinToolsDialog })),
);

/** Render subtle 5px-radius "Direct" badge for pinned tools */
export function PinnedDirectBadge({ globalOnly = false }: { globalOnly?: boolean }) {
  const { t } = useI18n();
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-[5px] border px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight select-none',
        globalOnly
          ? 'border-border bg-card-subtle text-ink-2'
          : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-400/15 dark:text-emerald-300',
      )}
    >
      {t('pinTools.directBadge')}
    </span>
  );
}

export interface PinToolRowButtonProps {
  pinned: boolean;
  globalPinnedOnly?: boolean;
  busy?: boolean;
  onClick: () => void;
}

/** Compact 26x26 6px-radius row pin toggle button (or muted locked indicator when globally pinned) */
export function PinToolRowButton({
  pinned,
  globalPinnedOnly = false,
  busy = false,
  onClick,
}: PinToolRowButtonProps) {
  const { t } = useI18n();
  const label = globalPinnedOnly
    ? t('pinTools.rowGlobalPinnedTip')
    : pinned
      ? t('pinTools.rowUnpinTip')
      : t('pinTools.rowPinTip');

  if (globalPinnedOnly) {
    return (
      <Tooltip content={label} side="top" sideOffset={6}>
        <span
          role="img"
          aria-label={label}
          title={label}
          data-pin-state="global-locked"
          className="inline-flex size-[26px] shrink-0 items-center justify-center rounded-[6px] border border-border bg-card-subtle text-ink-3 cursor-default select-none"
        >
          <PushPin weight="fill" className="size-3.5 opacity-65" />
        </span>
      </Tooltip>
    );
  }

  return (
    <Tooltip content={label} side="top" sideOffset={6}>
      <button
        type="button"
        disabled={busy}
        aria-label={label}
        aria-pressed={pinned}
        data-pin-state={pinned ? 'pinned' : 'unpinned'}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        className={cn(
          'inline-flex size-[26px] shrink-0 items-center justify-center rounded-[6px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-45 cursor-pointer select-none',
          pinned
            ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 hover:bg-emerald-500/18 dark:border-emerald-400/35 dark:bg-emerald-400/15 dark:text-emerald-300'
            : 'border-transparent text-ink-3 hover:bg-surface-hover hover:text-foreground',
        )}
      >
        <PushPin weight={pinned ? 'fill' : 'regular'} className="size-3.5" />
      </button>
    </Tooltip>
  );
}

export interface PinToolsTriggerProps {
  project: string | null;
  projectName?: string;
  pinnedCount: number;
  size?: 'toolbar' | 'settings';
  onSaved?: (pinnedTools: string[]) => void;
}

/** Secondary trigger button that lazily mounts PinToolsDialog on demand */
export function PinToolsTrigger({
  project,
  projectName,
  pinnedCount,
  size = 'toolbar',
  onSaved,
}: PinToolsTriggerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const label =
    project !== null
      ? pinnedCount > 0
        ? t('pinTools.entryProjectCount', { count: pinnedCount })
        : t('pinTools.entryProject')
      : pinnedCount > 0
        ? t('pinTools.entryGlobalCount', { count: pinnedCount })
        : t('pinTools.entryGlobal');

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          'inline-flex shrink-0 items-center gap-1.5 border font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none tabular-nums',
          size === 'settings'
            ? 'h-7 rounded-[6px] px-2.5 text-[0.71875rem]'
            : 'h-8 rounded-[8px] px-2.5 text-[0.75rem]',
          pinnedCount > 0
            ? 'border-emerald-500/35 bg-emerald-500/[0.08] text-emerald-700 hover:bg-emerald-500/[0.14] dark:border-emerald-400/30 dark:bg-emerald-400/[0.12] dark:text-emerald-300'
            : 'border-border-strong bg-card text-foreground hover:bg-card-subtle',
        )}
      >
        <PushPin weight={pinnedCount > 0 ? 'fill' : 'regular'} className="size-3.5 shrink-0" />
        <span>{label}</span>
      </button>
      {open && (
        <Suspense fallback={null}>
          <LazyPinToolsDialog
            open={open}
            onOpenChange={setOpen}
            project={project}
            projectName={projectName}
            onSaved={onSaved}
          />
        </Suspense>
      )}
    </>
  );
}

/** Manage single-row global pin toggles sequentially without clobbering concurrent writes */
export function useGlobalPinToggle(onChanged?: () => void) {
  const [pinningTools, setPinningTools] = useState<Record<string, boolean>>({});
  const inFlightRef = useRef<Set<string>>(new Set());
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const toggleGlobalPin = useCallback(
    (upstreamName: string, originalName: string, nextPinned: boolean): Promise<void> => {
      const toolId = formatPinToolId(upstreamName, originalName);
      if (inFlightRef.current.has(toolId)) return queueRef.current;
      inFlightRef.current.add(toolId);
      setPinningTools((prev) => ({ ...prev, [toolId]: true }));

      const run = async () => {
        try {
          const settings = await getSettings();
          const currentPins = settings.config.pinnedTools ?? [];
          const nextPins = togglePinnedToolList(currentPins, toolId, nextPinned);
          await updatePinnedTools({ project: null, pinnedTools: nextPins });
          if (!mountedRef.current) return;
          appToast.toolMutationSuccess(
            translate(nextPinned ? 'pinTools.toast.pinned' : 'pinTools.toast.unpinned', {
              tool: originalName,
            }),
          );
          onChangedRef.current?.();
        } catch (err: unknown) {
          if (!mountedRef.current) return;
          appToast.error(translate('pinTools.toast.saveFailed'), getErrorMessage(err));
        } finally {
          inFlightRef.current.delete(toolId);
          if (mountedRef.current) {
            setPinningTools((prev) => {
              if (!prev[toolId]) return prev;
              const next = { ...prev };
              delete next[toolId];
              return next;
            });
          }
        }
      };

      const nextPromise = queueRef.current.then(run, run);
      queueRef.current = nextPromise;
      return nextPromise;
    },
    [],
  );

  return { pinningTools, toggleGlobalPin };
}
