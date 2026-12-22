import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DialogPortalContainerContext } from '@/components/ui/overlays';
import { EASE_OUT } from '@/lib/ease';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useWindowReposition } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { LocalClientGlyph } from './LocalClientGlyph';
import type { AggregatedSkillLocation, LocalSkillAggregationKind } from './local-skill-aggregation';

export interface LocalLocationClusterProps {
  kind: LocalSkillAggregationKind;
  locations: readonly AggregatedSkillLocation[];
  align?: 'start' | 'end';
}

const MAX_VISIBLE_ICONS = 4;
const CARD_WIDTH_PX = 316;
const CARD_GAP_PX = 6;
const VIEWPORT_PADDING_PX = 8;
const HOVER_CLOSE_DELAY_MS = 120;
const HOVER_CARD_ENTER = { duration: 0.13, ease: EASE_OUT } as const;
const HOVER_CARD_EXIT = { duration: 0.095, ease: EASE_OUT } as const;
const ZERO_TRANSITION = { duration: 0 } as const;

interface ClusterHoverCoords {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  transformOrigin: string;
  bridgeLeft: number;
  bridgeTop: number;
  bridgeWidth: number;
  bridgeHeight: number;
}

const HOVER_HEADER_KEYS = {
  single: 'skills.local.hoverSingleLocation',
  same_source: 'skills.local.hoverSameSource',
  identical_copies: 'skills.local.hoverIdenticalCopies',
  diff_versions: 'skills.local.hoverDiffVersions',
} as const;

/** Pure icon-only location cluster with floating hover detail card */
export function LocalLocationCluster({
  kind,
  locations,
  align = 'end',
}: LocalLocationClusterProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const portalHost = useContext(DialogPortalContainerContext);

  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const [coords, setCoords] = useState<ClusterHoverCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPendingClose = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearPendingClose(), [clearPendingClose]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const width = Math.min(CARD_WIDTH_PX, Math.max(200, vw - VIEWPORT_PADDING_PX * 2));
    const rawLeft = align === 'start' ? rect.left : rect.right - width;
    const left = Math.max(VIEWPORT_PADDING_PX, Math.min(rawLeft, vw - width - VIEWPORT_PADDING_PX));
    const spaceBelow = vh - rect.bottom - CARD_GAP_PX - VIEWPORT_PADDING_PX;
    const spaceAbove = rect.top - CARD_GAP_PX - VIEWPORT_PADDING_PX;
    const openAbove = spaceBelow < 140 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(260, openAbove ? spaceAbove : spaceBelow));

    setCoords({
      left,
      top: openAbove
        ? undefined
        : Math.min(rect.bottom + CARD_GAP_PX, vh - maxHeight - VIEWPORT_PADDING_PX),
      bottom: openAbove ? Math.max(0, vh - rect.top + CARD_GAP_PX) : undefined,
      maxHeight,
      transformOrigin: openAbove
        ? align === 'start'
          ? 'bottom left'
          : 'bottom right'
        : align === 'start'
          ? 'top left'
          : 'top right',
      bridgeLeft: Math.min(left, rect.left),
      bridgeTop: openAbove ? rect.top - CARD_GAP_PX - 2 : rect.bottom - 2,
      bridgeWidth: Math.max(width, rect.width),
      bridgeHeight: CARD_GAP_PX + 6,
    });
  }, [align]);

  useWindowReposition(open, updatePosition);

  useDismiss(
    open,
    () => {
      clearPendingClose();
      setOpen(false);
    },
    cardRef,
    { ignore: (target) => Boolean(triggerRef.current?.contains(target)) },
  );

  const openCard = useCallback(() => {
    clearPendingClose();
    updatePosition();
    setOpen(true);
  }, [clearPendingClose, updatePosition]);

  const scheduleClose = useCallback(() => {
    clearPendingClose();
    closeTimerRef.current = setTimeout(() => setOpen(false), HOVER_CLOSE_DELAY_MS);
  }, [clearPendingClose]);

  const hoverHandlers = {
    onPointerEnter: openCard,
    onMouseEnter: openCard,
    onPointerLeave: scheduleClose,
    onMouseLeave: scheduleClose,
  };

  const visibleLocations = locations.slice(0, MAX_VISIBLE_ICONS);
  const overflowCount = Math.max(0, locations.length - MAX_VISIBLE_ICONS);

  const renderHoverCard = () => {
    if (typeof document === 'undefined') return null;
    const mountHost = portalHost ?? document.body;
    const isVisible = open && locations.length > 0;

    return createPortal(
      <>
        {isVisible && coords ? (
          <div
            aria-hidden="true"
            {...hoverHandlers}
            style={{
              position: 'fixed',
              left: coords.bridgeLeft,
              top: coords.bridgeTop,
              width: coords.bridgeWidth,
              height: coords.bridgeHeight,
              zIndex: 49,
            }}
          />
        ) : null}
        <AnimatePresence
          onExitComplete={() => {
            if (!openRef.current) setCoords(null);
          }}
        >
          {isVisible ? (
            <motion.div
              key="local-location-hover-card"
              ref={cardRef}
              role="tooltip"
              data-local-location-hover-card="true"
              initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
              animate={
                coords
                  ? {
                      opacity: 1,
                      scale: 1,
                      transition: reduce ? ZERO_TRANSITION : HOVER_CARD_ENTER,
                    }
                  : reduce
                    ? { opacity: 0 }
                    : { opacity: 0, scale: 0.97 }
              }
              exit={
                reduce
                  ? { opacity: 0, transition: ZERO_TRANSITION }
                  : { opacity: 0, scale: 0.97, transition: HOVER_CARD_EXIT }
              }
              onClick={(e) => e.stopPropagation()}
              {...hoverHandlers}
              style={{
                position: 'fixed',
                left: coords ? coords.left : 0,
                ...(coords?.bottom !== undefined
                  ? { bottom: coords.bottom }
                  : { top: coords ? coords.top : 0 }),
                maxHeight: coords?.maxHeight,
                visibility: coords ? 'visible' : 'hidden',
                transformOrigin:
                  coords?.transformOrigin ?? (align === 'start' ? 'top left' : 'top right'),
                zIndex: 55,
              }}
              className="flex w-[19.75rem] flex-col overflow-hidden rounded-[10px] border border-border-strong bg-popover p-2.5 text-popover-foreground shadow-xl"
            >
              <div className="mb-2 text-[0.71875rem] font-semibold text-foreground">
                {t(HOVER_HEADER_KEYS[kind])}
              </div>
              <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto">
                {locations.map((loc) => (
                  <div
                    key={`${loc.client.targetId}:${loc.entry.path}`}
                    data-local-hover-location-item={loc.client.targetId}
                    className="flex items-start gap-2 text-[0.71875rem]"
                  >
                    <span className="mt-0.5 shrink-0">
                      <LocalClientGlyph client={loc.client} size={16} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-foreground">{loc.clientLabel}</div>
                      <div
                        title={loc.entry.path}
                        className="truncate font-mono text-[0.65625rem] text-ink-3"
                      >
                        {loc.entry.path}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </>,
      mountHost,
    );
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-local-location-cluster="true"
        onClick={(e) => {
          e.stopPropagation();
          if (open) {
            setOpen(false);
          } else {
            openCard();
          }
        }}
        onFocus={openCard}
        onBlur={scheduleClose}
        {...hoverHandlers}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-[6px] py-0.5 select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
      >
        {visibleLocations.map((loc) => (
          <span
            key={`${loc.client.targetId}:${loc.entry.path}`}
            data-local-cluster-icon={loc.client.targetId}
            className="inline-flex shrink-0 items-center justify-center"
          >
            <LocalClientGlyph client={loc.client} size={18} />
          </span>
        ))}
        {overflowCount > 0 ? (
          <span
            data-local-cluster-overflow="true"
            className="text-[0.6875rem] font-medium tabular-nums text-ink-3"
          >
            +{overflowCount}
          </span>
        ) : null}
      </button>

      {renderHoverCard()}
    </>
  );
}
