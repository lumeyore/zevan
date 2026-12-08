import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { CaretDown, CaretUpDown, Check, Eyedropper } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HexColorPicker } from 'react-colorful';
import {
  OVERLAY_ENTER_TRANSITION,
  OVERLAY_EXIT_TRANSITION,
  resolvePopoverTransformOrigin,
} from '@/components/ui/overlays';
import { useI18n } from '@/lib/i18n';
import {
  hexToRgb,
  isHexColor,
  isLightHexSurface,
  isPresetRouteColor,
  normalizePickerColorHex,
  ROUTE_COLOR_FAMILIES,
  resolveProjectTagStyle,
  rgbToHex,
} from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';

// Conic rainbow wheel gradient definition
const RAINBOW_CONIC_BG =
  'conic-gradient(from 0deg, #F58514, #F9CA10, #3BCE54, #23C6E7, #1D73ED, #9139D0, #E02985, #F58514)';

/** Render live preview badge synced with route color selection */
export function RouteColorPreviewTag({
  color,
  label,
  className,
}: {
  color: string | null | undefined;
  label: string;
  className?: string;
}) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const hex = normalizePickerColorHex(color);
  const tone = resolveProjectTagStyle(hex, isDark);

  return (
    <span
      className={cn(
        'inline-flex max-w-[230px] shrink-0 items-center gap-1.5 rounded-[6px] border px-1.5 py-[1px] text-[0.6875rem] font-medium select-none',
        className,
      )}
      style={{
        backgroundColor: tone.backgroundColor,
        borderColor: tone.borderColor,
        color: tone.color,
      }}
    >
      <span
        aria-hidden="true"
        className="size-[6px] shrink-0 rounded-full"
        style={{ backgroundColor: tone.hex }}
      />
      <span className="truncate">{label}</span>
      <span className="shrink-0 font-mono text-[0.625rem] opacity-75">{hex}</span>
    </span>
  );
}

interface EyeDropperResult {
  // Sampled hex color value
  sRGBHex: string;
}

interface EyeDropperInstance {
  // Open system screen eyedropper
  open: () => Promise<EyeDropperResult>;
}

declare global {
  interface Window {
    // Browser native EyeDropper constructor
    EyeDropper?: new () => EyeDropperInstance;
  }
}

export interface RouteColorPickerProps {
  // Current color value
  value: string | null | undefined;
  // Color change callback
  onChange: (hex: string) => void;
  // Host surface variant: card/popover
  surface?: 'card' | 'popover';
  // Extra container class name
  className?: string;
}

const STEP_ROWS = [1, 2, 3] as const;

/** Shared 12x4 circular route color picker */
export function RouteColorPicker({
  value,
  onChange,
  surface = 'card',
  className,
}: RouteColorPickerProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const activeHex = useMemo(() => normalizePickerColorHex(value), [value]);
  const isCustomColor = useMemo(() => !isPresetRouteColor(activeHex), [activeHex]);
  const ringOffsetClass = surface === 'popover' ? 'ring-offset-popover' : 'ring-offset-card';
  const badgeRingClass = surface === 'popover' ? 'ring-popover' : 'ring-card';

  const [expanded, setExpanded] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [inputMode, setInputMode] = useState<'hex' | 'rgb'>('hex');
  const [hexDraft, setHexDraft] = useState(activeHex);

  const rainbowBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [floatingCoords, setFloatingCoords] = useState<{
    x: number;
    y: number;
    placement: string;
  } | null>(null);

  const supportsEyeDropper =
    typeof window !== 'undefined' && typeof window.EyeDropper === 'function';

  useEffect(() => {
    setHexDraft(activeHex);
  }, [activeHex]);

  // Synchronously compute 2D color popover coordinates
  useLayoutEffect(() => {
    if (!popoverOpen || !rainbowBtnRef.current || !popoverRef.current) return;
    const referenceEl = rainbowBtnRef.current;
    const floatingEl = popoverRef.current;

    const update = () => {
      void computePosition(referenceEl, floatingEl, {
        placement: 'bottom-end',
        middleware: [offset(8), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y, placement }) => {
        setFloatingCoords({ x, y, placement });
      });
    };

    update();
    return autoUpdate(referenceEl, floatingEl, update);
  }, [popoverOpen]);

  // Close floating color picker on outside click or Escape
  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || rainbowBtnRef.current?.contains(target)) {
        return;
      }
      setPopoverOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [popoverOpen]);

  const rgb = useMemo(() => hexToRgb(activeHex), [activeHex]);

  // Handle preset swatch selection
  const handleSelectSwatch = (hex: string) => {
    onChange(hex.toUpperCase());
  };

  // Handle 2D color picker drag change
  const handlePickerChange = (nextHex: string) => {
    const upper = nextHex.toUpperCase();
    setHexDraft(upper);
    onChange(upper);
  };

  // Handle HEX input text change
  const handleHexInputChange = (raw: string) => {
    const cleaned = raw.startsWith('#') ? raw.slice(0, 7) : `#${raw.slice(0, 6)}`;
    setHexDraft(cleaned.toUpperCase());
    if (isHexColor(cleaned)) {
      onChange(cleaned.toUpperCase());
    }
  };

  // Handle single RGB channel input change
  const handleRgbChannelChange = (channel: 'r' | 'g' | 'b', raw: string) => {
    const parsed = raw.trim() === '' ? 0 : Number.parseInt(raw, 10);
    if (Number.isNaN(parsed)) return;
    const clamped = Math.max(0, Math.min(255, parsed));
    const next = { ...rgb, [channel]: clamped };
    const nextHex = rgbToHex(next.r, next.g, next.b);
    setHexDraft(nextHex);
    onChange(nextHex);
  };

  // Invoke native screen eyedropper
  const handleEyeDropper = async () => {
    if (!window.EyeDropper) return;
    try {
      const dropper = new window.EyeDropper();
      const res = await dropper.open();
      if (res?.sRGBHex && isHexColor(res.sRGBHex)) {
        const upper = res.sRGBHex.toUpperCase();
        setHexDraft(upper);
        onChange(upper);
      }
    } catch {
      // Exit silently when user cancels color sampling
    }
  };

  return (
    <div
      className={cn('relative w-fit max-w-full select-none', className)}
      role="group"
      aria-label={t('projects.color.pickerAria')}
    >
      <div className="flex items-center px-1 py-1">
        <div className="grid shrink-0 grid-cols-12 gap-2">
          {ROUTE_COLOR_FAMILIES.map((family) => {
            const hex = family.steps[0];
            const selected = activeHex === hex;
            const darkCheck = isLightHexSurface(hex);
            return (
              <button
                key={family.id}
                type="button"
                title={`${family.label} (${hex})`}
                aria-label={t('projects.color.selectPrimaryAria', { label: family.label, hex })}
                aria-pressed={selected}
                onClick={() => handleSelectSwatch(hex)}
                className={cn(
                  'grid size-5 shrink-0 place-items-center rounded-full transition-transform cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                  selected
                    ? cn('ring-[1.5px] ring-foreground ring-offset-2', ringOffsetClass)
                    : 'hover:scale-110',
                )}
                style={{ backgroundColor: hex }}
              >
                {selected && (
                  <Check
                    weight="bold"
                    className={cn('size-2.5', darkCheck ? 'text-zinc-900' : 'text-white')}
                  />
                )}
              </button>
            );
          })}
        </div>

        {/* Hairline vertical divider between presets and custom controls */}
        <span aria-hidden="true" className="mx-2.5 h-4 w-px shrink-0 bg-border" />

        {/* Custom swatch trigger and tonal ramp expand button */}
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            ref={rainbowBtnRef}
            type="button"
            title={
              isCustomColor
                ? t('projects.color.customWithHex', { hex: activeHex })
                : t('projects.color.custom')
            }
            aria-label={t('projects.color.openCustomAria')}
            aria-expanded={popoverOpen}
            onClick={() => setPopoverOpen((prev) => !prev)}
            className={cn(
              'relative grid size-5 shrink-0 place-items-center rounded-full transition-transform cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
              isCustomColor || popoverOpen
                ? cn('ring-[1.5px] ring-foreground ring-offset-2', ringOffsetClass)
                : 'hover:scale-110',
            )}
            style={
              isCustomColor ? { backgroundColor: activeHex } : { background: RAINBOW_CONIC_BG }
            }
          >
            {isCustomColor && (
              <>
                <Check
                  weight="bold"
                  className={cn(
                    'size-2.5',
                    isLightHexSurface(activeHex) ? 'text-zinc-900' : 'text-white',
                  )}
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-1',
                    badgeRingClass,
                  )}
                  style={{ background: RAINBOW_CONIC_BG }}
                />
              </>
            )}
          </button>

          <button
            type="button"
            aria-label={
              expanded
                ? t('projects.color.collapseShadesAria')
                : t('projects.color.expandShadesAria')
            }
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="grid size-6 shrink-0 place-items-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
          >
            <CaretDown
              weight="bold"
              className={cn(
                'size-3.5 transition-transform',
                reduce ? 'duration-0' : 'duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
                expanded && 'rotate-180 text-foreground',
              )}
            />
          </button>
        </div>
      </div>

      {/* Expanded tonal ramp swatches */}
      <div
        className={cn(
          'grid transition-[grid-template-rows,opacity]',
          reduce ? 'duration-0' : 'duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
          expanded
            ? 'grid-rows-[1fr] opacity-100'
            : 'grid-rows-[0fr] opacity-0 pointer-events-none',
        )}
      >
        <div className="min-h-0 overflow-hidden px-1">
          <div className="flex flex-col gap-2 pt-1 pb-1">
            {STEP_ROWS.map((stepIdx) => (
              <div key={stepIdx} className="grid w-fit grid-cols-12 gap-2">
                {ROUTE_COLOR_FAMILIES.map((family) => {
                  const hex = family.steps[stepIdx];
                  const selected = activeHex === hex;
                  const darkCheck = isLightHexSurface(hex);
                  return (
                    <button
                      key={`${family.id}-${stepIdx}`}
                      type="button"
                      tabIndex={expanded ? 0 : -1}
                      title={`${family.label} ${stepIdx + 1} (${hex})`}
                      aria-label={t('projects.color.selectShadeAria', { label: family.label, hex })}
                      aria-pressed={selected}
                      onClick={() => handleSelectSwatch(hex)}
                      className={cn(
                        'grid size-5 shrink-0 place-items-center rounded-full transition-transform cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                        selected
                          ? cn('ring-[1.5px] ring-foreground ring-offset-2', ringOffsetClass)
                          : 'hover:scale-110',
                      )}
                      style={{ backgroundColor: hex }}
                    >
                      {selected && (
                        <Check
                          weight="bold"
                          className={cn('size-2.5', darkCheck ? 'text-zinc-900' : 'text-white')}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Custom 2D floating color popover */}
      <AnimatePresence onExitComplete={() => setFloatingCoords(null)}>
        {popoverOpen && (
          <motion.div
            key="route-color-popover"
            ref={popoverRef}
            role="dialog"
            aria-label={t('projects.color.customDialogAria')}
            initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
            animate={
              floatingCoords
                ? {
                    opacity: 1,
                    scale: 1,
                    transition: reduce ? { duration: 0 } : OVERLAY_ENTER_TRANSITION,
                  }
                : reduce
                  ? { opacity: 0 }
                  : { opacity: 0, scale: 0.97 }
            }
            exit={
              reduce
                ? { opacity: 0, transition: { duration: 0 } }
                : { opacity: 0, scale: 0.97, transition: OVERLAY_EXIT_TRANSITION }
            }
            style={
              {
                position: 'absolute',
                left: floatingCoords ? `${floatingCoords.x}px` : 0,
                top: floatingCoords ? `${floatingCoords.y}px` : 'calc(100% + 8px)',
                visibility: floatingCoords ? 'visible' : 'hidden',
                transformOrigin: resolvePopoverTransformOrigin(
                  floatingCoords?.placement ?? 'bottom-end',
                ),
                '--zv-hue-offset': supportsEyeDropper ? '62px' : '30px',
              } as React.CSSProperties
            }
            className="zv-color-popover z-50 w-[248px] space-y-3 rounded-[10px] border border-border-strong bg-popover p-3 text-popover-foreground shadow-[0_12px_32px_-8px_rgba(15,23,42,0.18),0_0_0_1px_rgba(15,23,42,0.04)] dark:shadow-[0_16px_38px_-8px_rgba(0,0,0,0.62)]"
          >
            {/* Saturation panel and hue slider */}
            <div className="relative">
              <HexColorPicker color={activeHex} onChange={handlePickerChange} />
              <div className="absolute bottom-[-6px] left-0 flex h-6 items-center gap-1.5">
                {supportsEyeDropper && (
                  <button
                    type="button"
                    title={t('projects.color.eyedropperTitle')}
                    aria-label={t('projects.color.eyedropperAria')}
                    onClick={() => void handleEyeDropper()}
                    className="relative grid size-6 shrink-0 place-items-center rounded-[6px] border border-border bg-card-subtle text-ink-2 transition-colors hover:border-border-strong hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1"
                  >
                    <Eyedropper className="size-3.5" />
                  </button>
                )}
                <span
                  aria-hidden="true"
                  className="size-5 shrink-0 rounded-full border border-black/12 shadow-2xs dark:border-white/18"
                  style={{ backgroundColor: activeHex }}
                />
              </div>
            </div>

            {/* Color format switcher and value inputs */}
            <div className="flex items-center gap-1.5 pt-1">
              <button
                type="button"
                aria-label={t('projects.color.toggleFormatAria')}
                onClick={() => setInputMode((m) => (m === 'hex' ? 'rgb' : 'hex'))}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-border bg-card-subtle px-2 text-[0.6875rem] font-semibold text-ink-2 transition-colors hover:border-border-strong hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
              >
                <span>{inputMode.toUpperCase()}</span>
                <CaretUpDown className="size-3 text-ink-3" />
              </button>

              {inputMode === 'hex' ? (
                <input
                  type="text"
                  aria-label={t('projects.color.hexValueAria')}
                  value={hexDraft}
                  spellCheck={false}
                  onChange={(e) => handleHexInputChange(e.target.value)}
                  onBlur={() => setHexDraft(activeHex)}
                  className="h-7 min-w-0 flex-1 rounded-[6px] border border-border bg-card-subtle px-2.5 font-mono text-[0.75rem] font-medium text-foreground uppercase transition-colors focus:border-border-strong focus:bg-card focus:outline-none"
                />
              ) : (
                <div className="grid min-w-0 flex-1 grid-cols-3 gap-1">
                  {(['r', 'g', 'b'] as const).map((ch) => (
                    <input
                      key={ch}
                      type="number"
                      min={0}
                      max={255}
                      aria-label={t('projects.color.channelAria', { channel: ch.toUpperCase() })}
                      value={rgb[ch]}
                      onChange={(e) => handleRgbChannelChange(ch, e.target.value)}
                      className="h-7 w-full min-w-0 rounded-[6px] border border-border bg-card-subtle px-1.5 text-center font-mono text-[0.71875rem] font-medium tabular-nums text-foreground transition-colors [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none focus:border-border-strong focus:bg-card focus:outline-none"
                    />
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
