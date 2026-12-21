import { ArrowUpRight, CaretDown, CaretRight, SquaresFour, X } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useContext, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DialogPortalContainerContext, getPopoverMotionProps } from '@/components/ui/overlays';
import { EASE_OUT } from '@/lib/ease';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useWindowReposition } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import type { ClientInstalledViewDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import { LocalClientGlyph } from './LocalClientGlyph';
import { ALL_LOCAL_CLIENTS_TARGET_ID, resolveClientAttentionLevel } from './local-skills-helpers';

export interface LocalClientFilterDropdownProps {
  sharedClient: ClientInstalledViewDto | null;
  otherClients: readonly ClientInstalledViewDto[];
  activeClient: ClientInstalledViewDto | null;
  isAllClients: boolean;
  allClientsCount: number;
  activeClientCount: number;
  searchMatchCounts?: ReadonlyMap<string, number>;
  isSearching: boolean;
  getClientLabel: (client: ClientInstalledViewDto) => string;
  onSelectClient: (targetId: string) => void;
  onOpenClientDir?: (rootDir: string) => void;
}

const POPOVER_WIDTH_PX = 296;
const POPOVER_GAP_PX = 6;
const VIEWPORT_PADDING_PX = 8;
const EMPTY_LIST_ENTER = { duration: 0.15, ease: EASE_OUT } as const;
const EMPTY_LIST_EXIT = { duration: 0.12, ease: EASE_OUT } as const;
const ZERO_TRANSITION = { duration: 0 } as const;

interface ClientDropdownCoords {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  transformOrigin: 'top left' | 'bottom left';
}

/** Toolbar dropdown filtering All Clients, Universal Directory, populated clients, and collapsible empty clients */
export function LocalClientFilterDropdown({
  sharedClient,
  otherClients,
  activeClient,
  isAllClients,
  allClientsCount,
  activeClientCount,
  searchMatchCounts,
  isSearching,
  getClientLabel,
  onSelectClient,
  onOpenClientDir,
}: LocalClientFilterDropdownProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const portalHost = useContext(DialogPortalContainerContext);

  const [open, setOpen] = useState(false);
  const [showEmptyClients, setShowEmptyClients] = useState(false);
  const [coords, setCoords] = useState<ClientDropdownCoords | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const triggerWrapRef = useRef<HTMLDivElement | null>(null);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const populatedClients = otherClients.filter((client) => client.entries.length > 0);
  const emptyClients = otherClients.filter((client) => client.entries.length === 0);

  const updatePosition = useCallback(() => {
    const anchor = triggerWrapRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const width = Math.min(POPOVER_WIDTH_PX, Math.max(220, vw - VIEWPORT_PADDING_PX * 2));
    const left = Math.max(
      VIEWPORT_PADDING_PX,
      Math.min(rect.left, vw - width - VIEWPORT_PADDING_PX),
    );
    const spaceBelow = vh - rect.bottom - POPOVER_GAP_PX - VIEWPORT_PADDING_PX;
    const spaceAbove = rect.top - POPOVER_GAP_PX - VIEWPORT_PADDING_PX;
    const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(180, Math.min(380, openAbove ? spaceAbove : spaceBelow));
    const top = openAbove
      ? undefined
      : Math.min(rect.bottom + POPOVER_GAP_PX, vh - maxHeight - VIEWPORT_PADDING_PX);
    const bottom = openAbove
      ? Math.max(VIEWPORT_PADDING_PX, vh - rect.top + POPOVER_GAP_PX)
      : undefined;
    setCoords({
      left,
      top,
      bottom,
      maxHeight,
      transformOrigin: openAbove ? 'bottom left' : 'top left',
    });
  }, []);

  useWindowReposition(open, updatePosition);

  const closeMenu = useCallback((reason?: 'escape' | 'pointer' | 'focus') => {
    setOpen(false);
    if (reason === 'escape') {
      triggerBtnRef.current?.focus();
    }
  }, []);

  useDismiss(open, closeMenu, menuRef, {
    behavior: 'consume',
    ignore: (target) => Boolean(triggerWrapRef.current?.contains(target)),
  });

  const handleChooseClient = (targetId: string) => {
    setOpen(false);
    onSelectClient(targetId);
  };

  const renderClientOption = (
    client: ClientInstalledViewDto,
    options?: { pathHint?: string; muted?: boolean },
  ) => {
    const isActive = !isAllClients && activeClient?.targetId === client.targetId;
    const displayCount = isSearching
      ? (searchMatchCounts?.get(client.targetId) ?? 0)
      : client.entries.length;
    const attention = resolveClientAttentionLevel(client.entries);
    const label = getClientLabel(client);

    return (
      <div
        key={client.targetId}
        className={cn(
          'group/client-item flex items-center gap-1 rounded-[6px] transition-colors',
          isActive
            ? 'bg-card-subtle text-foreground'
            : options?.muted
              ? 'text-ink-3 hover:bg-surface-hover hover:text-foreground'
              : 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
        )}
      >
        <button
          type="button"
          aria-current={isActive ? 'true' : undefined}
          data-local-client-item={client.targetId}
          data-local-client-count={displayCount}
          onClick={() => handleChooseClient(client.targetId)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1.5 text-left zv-focus-ring"
        >
          <LocalClientGlyph client={client} size={16} />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[0.78125rem] font-medium">{label}</span>
              {attention !== 'none' ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-[6px] shrink-0 rounded-full',
                    attention === 'error' ? 'bg-destructive' : 'bg-amber-500',
                  )}
                />
              ) : null}
            </div>
            {options?.pathHint ? (
              <div className="truncate font-mono text-[0.65625rem] text-ink-3">
                {options.pathHint}
              </div>
            ) : null}
          </div>
          <span className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3">{displayCount}</span>
        </button>

        {onOpenClientDir && client.rootDir ? (
          <button
            type="button"
            data-local-client-open-dir={client.targetId}
            aria-label={`${t('skills.local.openDirShort')} · ${label}`}
            title={client.rootDir}
            onClick={(event) => {
              event.stopPropagation();
              onOpenClientDir(client.rootDir);
            }}
            className="mr-1 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-ink-3 opacity-0 transition-opacity group-hover/client-item:opacity-100 hover:bg-card hover:text-foreground focus-visible:opacity-100 zv-focus-ring"
          >
            <ArrowUpRight className="size-3.5" />
          </button>
        ) : null}
      </div>
    );
  };

  const renderPopover = () => {
    if (typeof document === 'undefined') return null;
    const mountHost = portalHost ?? document.body;
    const motionProps = getPopoverMotionProps(reduce, Boolean(coords));

    return createPortal(
      <AnimatePresence
        onExitComplete={() => {
          if (!openRef.current) {
            setCoords(null);
            setShowEmptyClients(false);
          }
        }}
      >
        {open ? (
          <motion.div
            key="local-client-filter-dropdown"
            ref={menuRef}
            role="dialog"
            aria-label={t('skills.local.allClients')}
            data-local-client-dropdown-menu="true"
            {...motionProps}
            style={{
              position: 'fixed',
              left: coords ? coords.left : 0,
              ...(coords?.bottom !== undefined
                ? { bottom: coords.bottom }
                : { top: coords ? coords.top : 0 }),
              maxHeight: coords?.maxHeight,
              visibility: coords ? 'visible' : 'hidden',
              transformOrigin: coords?.transformOrigin ?? 'top left',
              zIndex: 55,
            }}
            className="flex w-[18.5rem] flex-col overflow-hidden rounded-[10px] border border-border-strong bg-popover p-1.5 text-popover-foreground shadow-lg"
          >
            <div className="min-h-0 flex-1 overflow-y-auto">
              <button
                type="button"
                aria-current={isAllClients ? 'true' : undefined}
                data-local-client-all="true"
                data-local-client-count={allClientsCount}
                onClick={() => handleChooseClient(ALL_LOCAL_CLIENTS_TARGET_ID)}
                className={cn(
                  'flex w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1.5 text-left transition-colors zv-focus-ring',
                  isAllClients
                    ? 'bg-card-subtle text-foreground'
                    : 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
                )}
              >
                <SquaresFour className="size-4 shrink-0 text-ink-2" />
                <span className="min-w-0 flex-1 truncate text-[0.78125rem] font-medium">
                  {t('skills.local.allClients')}
                </span>
                <span className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3">
                  {allClientsCount}
                </span>
              </button>

              {sharedClient ? (
                <div className="mt-0.5">
                  {renderClientOption(sharedClient, {
                    pathHint: sharedClient.rootDir,
                  })}
                </div>
              ) : null}

              {populatedClients.length > 0 ? (
                <>
                  <div role="separator" className="my-1.5 h-px bg-border" />
                  <div className="px-2 py-1 text-[0.6875rem] font-medium text-ink-3">
                    {t('skills.local.clientsWithSkills')}
                  </div>
                  <div data-local-populated-clients="true" className="space-y-0.5">
                    {populatedClients.map((client) => renderClientOption(client))}
                  </div>
                </>
              ) : null}

              {emptyClients.length > 0 ? (
                <>
                  <div role="separator" className="my-1.5 h-px bg-border" />
                  <button
                    type="button"
                    aria-expanded={showEmptyClients}
                    data-local-toggle-empty-clients="true"
                    onClick={() => setShowEmptyClients((prev) => !prev)}
                    className="flex w-full cursor-pointer items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-left text-[0.71875rem] font-medium text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground"
                  >
                    <CaretRight
                      aria-hidden="true"
                      className={cn(
                        'size-3 shrink-0 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
                        showEmptyClients && 'rotate-90',
                      )}
                    />
                    <span className="truncate tabular-nums">
                      {t(
                        showEmptyClients
                          ? 'skills.local.collapseEmptyClients'
                          : 'skills.local.expandEmptyClients',
                        { count: emptyClients.length },
                      )}
                    </span>
                  </button>
                  <AnimatePresence initial={false}>
                    {showEmptyClients ? (
                      <motion.div
                        key="local-empty-clients-list"
                        data-local-empty-clients-list="true"
                        initial={reduce ? false : { height: 0, opacity: 0 }}
                        animate={{
                          height: 'auto',
                          opacity: 1,
                          transition: reduce ? ZERO_TRANSITION : EMPTY_LIST_ENTER,
                        }}
                        exit={{
                          height: 0,
                          opacity: 0,
                          transition: reduce ? ZERO_TRANSITION : EMPTY_LIST_EXIT,
                        }}
                        className="mt-0.5 space-y-0.5 overflow-hidden"
                      >
                        {emptyClients.map((client) => renderClientOption(client, { muted: true }))}
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                </>
              ) : null}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>,
      mountHost,
    );
  };

  return (
    <>
      <div
        ref={triggerWrapRef}
        className={cn(
          'inline-flex h-7.5 shrink-0 items-center rounded-lg border text-[13px] shadow-none transition-colors',
          !isAllClients && activeClient ? 'zv-control-flat-active font-medium' : 'zv-filter-idle',
        )}
      >
        <button
          ref={triggerBtnRef}
          type="button"
          aria-expanded={open}
          aria-haspopup="dialog"
          data-local-client-dropdown-trigger="true"
          data-local-active-target={
            isAllClients ? ALL_LOCAL_CLIENTS_TARGET_ID : activeClient?.targetId
          }
          onClick={() => setOpen((prev) => !prev)}
          className={cn(
            'inline-flex h-full max-w-[12rem] cursor-pointer items-center gap-1.5 rounded-[6px] pl-2.5 text-left font-medium zv-focus-ring',
            !isAllClients && activeClient ? 'pr-1' : 'pr-2.5',
          )}
        >
          {isAllClients || !activeClient ? (
            <>
              <SquaresFour className="size-3.5 shrink-0 text-ink-2" />
              <span className="truncate">{t('skills.local.allClients')}</span>
              <span className="shrink-0 tabular-nums text-ink-3">{allClientsCount}</span>
            </>
          ) : (
            <>
              <LocalClientGlyph client={activeClient} size={16} />
              <span className="truncate">{getClientLabel(activeClient)}</span>
              <span className="shrink-0 tabular-nums text-ink-3">{activeClientCount}</span>
            </>
          )}
          <CaretDown
            aria-hidden="true"
            className={cn(
              'size-3 shrink-0 text-ink-3 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
              open && 'rotate-180',
            )}
          />
        </button>

        {!isAllClients && activeClient ? (
          <button
            type="button"
            aria-label={t('common.close')}
            data-local-client-clear="true"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              setOpen(false);
              onSelectClient(ALL_LOCAL_CLIENTS_TARGET_ID);
            }}
            className="mr-1 inline-flex size-4.5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-ink-3 transition-colors hover:bg-black/[0.08] hover:text-foreground zv-focus-ring dark:hover:bg-white/[0.14]"
          >
            <X className="size-3" />
          </button>
        ) : null}
      </div>

      {renderPopover()}
    </>
  );
}
