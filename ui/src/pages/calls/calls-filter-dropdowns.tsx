import { CaretDown, Check } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ClientIcon, findPresetClient } from '@/components/client-icon';
import type { MultiFilterOption } from '@/components/multi-filter-combobox';
import { DialogPortalContainerContext, getPopoverMotionProps } from '@/components/ui/overlays';
import {
  type CallStatusCounts,
  GLOBAL_PROJECT_SENTINEL,
  normalizeCallProjectQueryValue,
} from '@/lib/api';
import { isBuiltinGatewayUpstream } from '@/lib/call-helpers';
import { resolveClientIconId } from '@/lib/format';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useWindowReposition } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { buildNodeMonogram, type ProjectTagStyle } from '@/lib/palette';
import { cn } from '@/lib/utils';

const POPOVER_GAP_PX = 5;
const VIEWPORT_PADDING_PX = 8;
const MAX_VISIBLE_CLIENT_ICONS = 3;

export const CALLS_TOOLBAR_TRIGGER_BASE_CLS = 'zv-toolbar-trigger h-7.5';

export function getCallsTriggerStateClass(active: boolean): string {
  return active ? 'zv-control-flat-active font-medium' : 'zv-filter-idle';
}

const OVERFLOW_PILL_CLS =
  'inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-border/80 bg-secondary px-1 text-[0.65625rem] font-medium leading-none tabular-nums text-ink-2 select-none';

const OPTION_ROW_CLS =
  'zv-focus-ring flex w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-left text-[0.75rem] transition-colors hover:bg-surface-hover select-none';

const STATUS_TAG_STYLES: Record<string, { pill: string; dot: string }> = {
  ok: {
    pill: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/15 dark:text-emerald-300',
    dot: 'bg-emerald-500',
  },
  tool_error: {
    pill: 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:border-rose-400/25 dark:bg-rose-500/15 dark:text-rose-300',
    dot: 'bg-rose-500',
  },
  failed: {
    pill: 'border-red-500/25 bg-red-500/10 text-red-700 dark:border-red-400/25 dark:bg-red-500/15 dark:text-red-300',
    dot: 'bg-red-500',
  },
  blocked: {
    pill: 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-300',
    dot: 'bg-amber-500',
  },
  cancelled: {
    pill: 'border-border bg-secondary text-ink-2',
    dot: 'bg-zinc-400 dark:bg-zinc-500',
  },
};

function OptionCheck({ picked }: { picked: boolean }) {
  return (
    <Check
      weight="bold"
      aria-hidden="true"
      className={cn('size-3.5 shrink-0', picked ? 'text-foreground' : 'text-transparent')}
    />
  );
}

function TriggerCaret({ open }: { open: boolean }) {
  return (
    <CaretDown
      aria-hidden="true"
      className={cn(
        'size-3 shrink-0 text-ink-3 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
        open && 'rotate-180',
      )}
    />
  );
}

function StatusTagPill({
  status,
  label,
  dataAttr,
}: {
  status: string;
  label: string;
  dataAttr: Record<string, string>;
}) {
  const style = STATUS_TAG_STYLES[status] ?? STATUS_TAG_STYLES.cancelled;
  return (
    <span
      {...dataAttr}
      className={cn(
        'inline-flex h-[20px] max-w-[120px] shrink-0 items-center gap-1.5 rounded-[5px] border px-1.5 text-[0.6875rem] font-medium leading-none select-none',
        style.pill,
      )}
    >
      <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', style.dot)} />
      <span className="truncate">{label}</span>
    </span>
  );
}

function ProjectTagPill({
  label,
  isGlobal,
  inMenu = false,
  tagStyle,
  dataAttr,
}: {
  label: string;
  isGlobal: boolean;
  inMenu?: boolean;
  tagStyle?: ProjectTagStyle;
  dataAttr: Record<string, string>;
}) {
  return (
    <span
      {...dataAttr}
      title={label}
      style={
        !isGlobal && tagStyle
          ? {
              backgroundColor: tagStyle.backgroundColor,
              borderColor: tagStyle.borderColor,
              color: tagStyle.color,
            }
          : undefined
      }
      className={cn(
        'inline-flex h-[20px] min-w-0 items-center gap-1 rounded-[5px] border px-1.5 text-[0.6875rem] font-medium leading-none select-none',
        !inMenu && 'max-w-[132px] shrink-0',
        (isGlobal || !tagStyle) && 'border-border bg-secondary text-ink-2',
      )}
    >
      {!isGlobal && tagStyle ? (
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: tagStyle.hex }}
        />
      ) : null}
      <span className={cn('truncate', !isGlobal && 'font-mono')}>{label}</span>
    </span>
  );
}

function ServiceTagPill({
  label,
  isBuiltin,
  dataAttr,
}: {
  label: string;
  isBuiltin: boolean;
  dataAttr: Record<string, string>;
}) {
  return (
    <span
      {...dataAttr}
      className={cn(
        'inline-flex h-[20px] max-w-[144px] shrink-0 items-center rounded-[5px] border px-1.5 text-[0.6875rem] font-medium leading-none select-none',
        isBuiltin
          ? 'border-indigo-500/25 bg-indigo-500/10 text-indigo-700 dark:border-indigo-400/25 dark:bg-indigo-500/15 dark:text-indigo-300'
          : 'border-border/80 bg-card-subtle font-mono text-foreground',
      )}
    >
      <span className="truncate">{label}</span>
    </span>
  );
}

function ClientGlyph({
  value,
  label,
  sizeClass,
}: {
  value: string;
  label: string;
  sizeClass: string;
}) {
  const iconId = resolveClientIconId(value, label);
  if (iconId) {
    return <ClientIcon id={iconId} className={cn(sizeClass, 'shrink-0')} />;
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        sizeClass,
        'inline-grid shrink-0 place-items-center rounded-[4px] bg-secondary text-[8.5px] font-bold leading-none text-ink-2',
      )}
    >
      {buildNodeMonogram(label)}
    </span>
  );
}

interface FilterPopoverCoords {
  left: number;
  maxWidth: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  transformOrigin: 'top left' | 'bottom left';
}

function FilterPopoverShell({
  open,
  onOpenChange,
  ariaLabel,
  menuDataAttr,
  minWidthPx = 184,
  maxWidthPx = 252,
  triggerRef,
  trigger,
  children,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  ariaLabel: string;
  menuDataAttr: string;
  minWidthPx?: number;
  maxWidthPx?: number;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  trigger: React.ReactNode;
  children: React.ReactNode;
}) {
  const reduce = useReducedMotion();
  const portalHost = useContext(DialogPortalContainerContext);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const [coords, setCoords] = useState<FilterPopoverCoords | null>(null);

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const width = Math.min(maxWidthPx, Math.max(0, vw - VIEWPORT_PADDING_PX * 2));
    const left = Math.max(
      VIEWPORT_PADDING_PX,
      Math.min(rect.left, vw - width - VIEWPORT_PADDING_PX),
    );
    const spaceBelow = vh - rect.bottom - POPOVER_GAP_PX - VIEWPORT_PADDING_PX;
    const spaceAbove = rect.top - POPOVER_GAP_PX - VIEWPORT_PADDING_PX;
    const openAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(160, Math.min(320, openAbove ? spaceAbove : spaceBelow));
    const top = openAbove
      ? undefined
      : Math.min(rect.bottom + POPOVER_GAP_PX, vh - maxHeight - VIEWPORT_PADDING_PX);
    const bottom = openAbove
      ? Math.max(VIEWPORT_PADDING_PX, vh - rect.top + POPOVER_GAP_PX)
      : undefined;
    setCoords({
      left,
      maxWidth: width,
      top,
      bottom,
      maxHeight,
      transformOrigin: openAbove ? 'bottom left' : 'top left',
    });
  }, [maxWidthPx, triggerRef]);

  useWindowReposition(open, updatePosition);

  const closeMenu = useCallback(
    (reason?: 'escape' | 'pointer' | 'focus') => {
      onOpenChange(false);
      if (reason === 'escape') triggerRef.current?.focus();
    },
    [onOpenChange, triggerRef],
  );

  useDismiss(open, closeMenu, menuRef, {
    behavior: 'consume',
    ignore: (target) => Boolean(triggerRef.current?.contains(target)),
  });

  const mountHost = portalHost ?? (typeof document !== 'undefined' ? document.body : null);
  const motionProps = getPopoverMotionProps(reduce, Boolean(coords));

  return (
    <>
      {trigger}
      {mountHost
        ? createPortal(
            <AnimatePresence
              onExitComplete={() => {
                if (!openRef.current) setCoords(null);
              }}
            >
              {open ? (
                <motion.div
                  key={menuDataAttr}
                  ref={menuRef}
                  role="listbox"
                  aria-label={ariaLabel}
                  {...{ [menuDataAttr]: 'true' }}
                  {...motionProps}
                  style={{
                    position: 'fixed',
                    left: coords ? coords.left : 0,
                    ...(coords?.bottom !== undefined
                      ? { bottom: coords.bottom }
                      : { top: coords ? coords.top : 0 }),
                    width: 'max-content',
                    minWidth: Math.min(minWidthPx, coords?.maxWidth ?? maxWidthPx),
                    maxWidth: coords?.maxWidth ?? maxWidthPx,
                    maxHeight: coords?.maxHeight,
                    visibility: coords ? 'visible' : 'hidden',
                    transformOrigin: coords?.transformOrigin ?? 'top left',
                    zIndex: 55,
                  }}
                  className="flex flex-col overflow-hidden rounded-[10px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_14px_34px_-12px_rgba(15,23,42,0.22)] dark:shadow-[0_16px_38px_-12px_rgba(0,0,0,0.65)]"
                >
                  <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">{children}</div>
                </motion.div>
              ) : null}
            </AnimatePresence>,
            mountHost,
          )
        : null}
    </>
  );
}

export interface CallsStatusDropdownProps {
  status: string;
  statusCounts: CallStatusCounts | null;
  onStatusChange: (next: string) => void;
}

/** Semantic tag-pill status dropdown for Call Logs filter toolbar */
export function CallsStatusDropdown({
  status,
  statusCounts,
  onStatusChange,
}: CallsStatusDropdownProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const statusItems = [
    ['ok', t('calls.status.tabOk'), statusCounts?.ok],
    ['tool_error', t('calls.status.toolError'), statusCounts?.toolError],
    ['failed', t('calls.status.failed'), statusCounts?.failed],
    ['blocked', t('calls.status.blocked'), statusCounts?.blocked],
    ['cancelled', t('calls.status.cancelled'), statusCounts?.cancelled],
  ] as const;

  const activeItem = statusItems.find(([val]) => val === status);
  const isActive = status !== 'all' && Boolean(activeItem);

  return (
    <div data-calls-status-select="true" className="shrink-0">
      <FilterPopoverShell
        open={open}
        onOpenChange={setOpen}
        ariaLabel={t('calls.filter.statusTabsAria')}
        menuDataAttr="data-calls-status-menu"
        minWidthPx={176}
        maxWidthPx={232}
        triggerRef={triggerRef}
        trigger={
          <button
            ref={triggerRef}
            type="button"
            aria-label={t('calls.filter.statusTabsAria')}
            aria-haspopup="listbox"
            aria-expanded={open}
            data-calls-status-trigger="true"
            onClick={() => setOpen((prev) => !prev)}
            className={cn(
              CALLS_TOOLBAR_TRIGGER_BASE_CLS,
              getCallsTriggerStateClass(isActive),
              isActive && 'pl-1.5',
            )}
          >
            {activeItem ? (
              <StatusTagPill
                status={activeItem[0]}
                label={activeItem[1]}
                dataAttr={{ 'data-calls-status-trigger-pill': activeItem[0] }}
              />
            ) : (
              <span className="truncate">{t('calls.filter.allStatuses')}</span>
            )}
            <TriggerCaret open={open} />
          </button>
        }
      >
        <button
          type="button"
          role="option"
          aria-selected={status === 'all'}
          data-calls-status-option="all"
          onClick={() => {
            onStatusChange('all');
            setOpen(false);
          }}
          className={cn(OPTION_ROW_CLS, status === 'all' && 'bg-card-subtle font-medium')}
        >
          <span className="truncate text-foreground">{t('calls.filter.allStatuses')}</span>
          <span className="flex shrink-0 items-center gap-1.5">
            {statusCounts?.all != null ? (
              <span className="text-[0.6875rem] tabular-nums text-ink-3">{statusCounts.all}</span>
            ) : null}
            <OptionCheck picked={status === 'all'} />
          </span>
        </button>

        <div role="separator" className="my-1 h-px bg-border" />

        {statusItems.map(([val, label, count]) => {
          const picked = status === val;
          return (
            <button
              key={val}
              type="button"
              role="option"
              aria-selected={picked}
              data-calls-status-option={val}
              onClick={() => {
                onStatusChange(val);
                setOpen(false);
              }}
              className={cn(OPTION_ROW_CLS, picked && 'bg-card-subtle')}
            >
              <StatusTagPill
                status={val}
                label={label}
                dataAttr={{ 'data-calls-status-option-pill': val }}
              />
              <span className="flex shrink-0 items-center gap-1.5">
                {count != null ? (
                  <span className="text-[0.6875rem] tabular-nums text-ink-3">{count}</span>
                ) : null}
                <OptionCheck picked={picked} />
              </span>
            </button>
          );
        })}
      </FilterPopoverShell>
    </div>
  );
}

export interface CallsMultiTagDropdownProps {
  variant: 'project' | 'client' | 'upstream';
  values: string[];
  options: readonly MultiFilterOption[];
  onChange: (next: string[]) => void;
}

/** Shared multi-select tag/icon dropdown for Project, Client (icon-only trigger), and Service filters */
export function CallsMultiFilterDropdown({
  variant,
  values,
  options,
  onChange,
}: CallsMultiTagDropdownProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionMap = useMemo(() => new Map(options.map((opt) => [opt.value, opt])), [options]);

  const meta =
    variant === 'project'
      ? {
          allLabel: t('calls.filter.allProjects'),
          ariaLabel: t('calls.filter.projectAria'),
          key: 'project',
        }
      : variant === 'client'
        ? {
            allLabel: t('calls.filter.allClients'),
            ariaLabel: t('calls.filter.clientAria'),
            key: 'client',
          }
        : {
            allLabel: t('calls.filter.allServices'),
            ariaLabel: t('calls.filter.upstreamAria'),
            key: 'upstream',
          };

  const resolveLabel = (val: string) => {
    const opt = optionMap.get(val);
    if (variant === 'project') {
      return normalizeCallProjectQueryValue(val) === GLOBAL_PROJECT_SENTINEL
        ? t('common.global')
        : opt?.label || val;
    }
    if (variant === 'client') {
      return opt?.label || findPresetClient(val)?.name || val;
    }
    return isBuiltinGatewayUpstream(val) ? t('common.builtinGateway') : opt?.label || val;
  };

  const selectedLabels = values.map(resolveLabel);
  const tooltip = selectedLabels.length > 0 ? selectedLabels.join(', ') : undefined;
  const triggerAria =
    variant === 'client' && selectedLabels.length > 0
      ? `${meta.ariaLabel}: ${selectedLabels.join(', ')}`
      : meta.ariaLabel;

  const toggleValue = (val: string) => {
    onChange(values.includes(val) ? values.filter((item) => item !== val) : [...values, val]);
  };

  const renderTriggerBody = () => {
    if (values.length === 0) return <span className="truncate">{meta.allLabel}</span>;
    if (variant === 'client') {
      const visible = values.slice(0, MAX_VISIBLE_CLIENT_ICONS);
      const overflow = Math.max(0, values.length - MAX_VISIBLE_CLIENT_ICONS);
      return (
        <span
          data-calls-client-trigger-icons="true"
          className="inline-flex shrink-0 items-center gap-1"
        >
          {visible.map((val) => (
            <span
              key={val}
              data-calls-client-trigger-icon={val}
              className="inline-flex items-center justify-center"
            >
              <ClientGlyph value={val} label={resolveLabel(val)} sizeClass="size-[15px]" />
            </span>
          ))}
          {overflow > 0 ? (
            <span data-calls-client-trigger-overflow={overflow} className={OVERFLOW_PILL_CLS}>
              {`+${overflow}`}
            </span>
          ) : null}
        </span>
      );
    }

    const firstVal = values[0];
    const overflow = Math.max(0, values.length - 1);
    const opt = optionMap.get(firstVal);
    return (
      <span className="inline-flex min-w-0 items-center gap-1">
        {variant === 'project' ? (
          <ProjectTagPill
            label={resolveLabel(firstVal)}
            isGlobal={normalizeCallProjectQueryValue(firstVal) === GLOBAL_PROJECT_SENTINEL}
            tagStyle={opt?.tagStyle}
            dataAttr={{ 'data-calls-project-trigger-pill': firstVal }}
          />
        ) : (
          <ServiceTagPill
            label={resolveLabel(firstVal)}
            isBuiltin={isBuiltinGatewayUpstream(firstVal)}
            dataAttr={{ 'data-calls-upstream-trigger-pill': firstVal }}
          />
        )}
        {overflow > 0 ? (
          <span
            {...{ [`data-calls-${meta.key}-trigger-overflow`]: overflow }}
            className={OVERFLOW_PILL_CLS}
          >
            {`+${overflow}`}
          </span>
        ) : null}
      </span>
    );
  };

  const renderOptionBadge = (opt: MultiFilterOption) => {
    if (variant === 'project') {
      const isGlobal = normalizeCallProjectQueryValue(opt.value) === GLOBAL_PROJECT_SENTINEL;
      return (
        <ProjectTagPill
          label={isGlobal ? t('common.global') : opt.label}
          isGlobal={isGlobal}
          tagStyle={!isGlobal ? opt.tagStyle : undefined}
          inMenu
          dataAttr={{ 'data-calls-project-option-pill': opt.value }}
        />
      );
    }
    if (variant === 'client') {
      return (
        <span
          data-calls-client-option-pill={opt.value}
          className="inline-flex min-w-0 items-center gap-1.5 rounded-[5px] border border-border/70 bg-card-subtle/70 px-1.5 py-[2px] text-[0.71875rem] font-medium text-foreground"
        >
          <ClientGlyph value={opt.value} label={opt.label} sizeClass="size-4" />
          <span className="truncate">{opt.label}</span>
        </span>
      );
    }
    const isBuiltin = isBuiltinGatewayUpstream(opt.value);
    return (
      <ServiceTagPill
        label={isBuiltin ? t('common.builtinGateway') : opt.label}
        isBuiltin={isBuiltin}
        dataAttr={{ 'data-calls-upstream-option-pill': opt.value }}
      />
    );
  };

  return (
    <div {...{ [`data-calls-${meta.key}-select`]: 'true' }} className="shrink-0">
      <FilterPopoverShell
        open={open}
        onOpenChange={setOpen}
        ariaLabel={meta.ariaLabel}
        maxWidthPx={variant === 'project' ? 320 : undefined}
        menuDataAttr={`data-calls-${meta.key}-menu`}
        triggerRef={triggerRef}
        trigger={
          <button
            ref={triggerRef}
            type="button"
            aria-label={triggerAria}
            aria-haspopup="listbox"
            aria-expanded={open}
            title={tooltip}
            {...{ [`data-calls-${meta.key}-trigger`]: 'true' }}
            onClick={() => setOpen((prev) => !prev)}
            className={cn(
              CALLS_TOOLBAR_TRIGGER_BASE_CLS,
              getCallsTriggerStateClass(values.length > 0),
              values.length > 0 && (variant === 'client' ? 'px-2' : 'pl-1.5'),
            )}
          >
            {renderTriggerBody()}
            <TriggerCaret open={open} />
          </button>
        }
      >
        <button
          type="button"
          role="option"
          aria-selected={values.length === 0}
          {...{ [`data-calls-${meta.key}-option-all`]: 'true' }}
          onClick={() => {
            onChange([]);
            setOpen(false);
          }}
          className={cn(OPTION_ROW_CLS, values.length === 0 && 'bg-card-subtle font-medium')}
        >
          <span className="truncate text-foreground">{meta.allLabel}</span>
          <OptionCheck picked={values.length === 0} />
        </button>

        <div role="separator" className="my-1 h-px bg-border" />

        {options.map((opt) => {
          const picked = values.includes(opt.value);
          return (
            <button
              key={opt.value}
              type="button"
              role="option"
              aria-selected={picked}
              {...{ [`data-calls-${meta.key}-option`]: opt.value }}
              onClick={() => toggleValue(opt.value)}
              className={cn(OPTION_ROW_CLS, picked && 'bg-card-subtle')}
            >
              {renderOptionBadge(opt)}
              <OptionCheck picked={picked} />
            </button>
          );
        })}
      </FilterPopoverShell>
    </div>
  );
}
