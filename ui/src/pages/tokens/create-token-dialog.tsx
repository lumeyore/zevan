import { DotsThree, X } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ClientIcon,
  type ClientIconId,
  findPresetClient,
  PRESET_CLIENT_OPTIONS,
} from '@/components/client-icon';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { Tooltip } from '@/components/motion/tooltip';
import { RouteColorPicker, RouteColorPreviewTag } from '@/components/route-color-picker';
import { useFloatingPopover } from '@/components/token-row-controls';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  getPopoverMotionProps,
  resolvePopoverTransformOrigin,
} from '@/components/ui/overlays';
import type { EntryTokenItem } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

// Styling for overflow client picker popover
export const OVERFLOW_CLIENT_PANEL_CLASS =
  'z-50 w-[372px] max-w-[calc(100vw-2rem)] rounded-[10px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_12px_32px_-8px_rgba(15,23,42,0.18)] dark:shadow-[0_16px_38px_-8px_rgba(0,0,0,0.62)]';

export interface CreateTokenDialogProps {
  open: boolean;
  initialColor: string;
  existingTokens: readonly EntryTokenItem[];
  createState: ButtonState;
  onOpenChange: (open: boolean) => void;
  onSubmit: (payload: { name: string; clientKind?: ClientIconId; color: string }) => Promise<void>;
}

/** Modal dialog for creating a new client entry token with preset icons and route color */
export function CreateTokenDialog({
  open,
  initialColor,
  existingTokens,
  createState,
  onOpenChange,
  onSubmit,
}: CreateTokenDialogProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();

  const [newName, setNewName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<ClientIconId | null>(null);
  const [newColor, setNewColor] = useState<string>(initialColor);

  const [moreOpen, setMoreOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const morePanelRef = useRef<HTMLDivElement | null>(null);
  const moreHoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [moreCoords, setMoreCoords] = useFloatingPopover({
    open: moreOpen,
    onClose: () => setMoreOpen(false),
    triggerRef: moreBtnRef,
    panelRef: morePanelRef,
    placement: 'bottom-end',
    offsetPx: 6,
  });

  useEffect(() => {
    if (open) {
      setSelectedPreset(null);
      setNewName('');
      setNameError(null);
      setMoreOpen(false);
      setNewColor(initialColor);
    } else {
      clearTimeout(moreHoverTimerRef.current);
      setMoreOpen(false);
      setNameError(null);
    }
  }, [open, initialColor]);

  useEffect(() => () => clearTimeout(moreHoverTimerRef.current), []);

  const hasOverflowPresets = PRESET_CLIENT_OPTIONS.length > 10;
  const primaryPresets = useMemo(
    () => (hasOverflowPresets ? PRESET_CLIENT_OPTIONS.slice(0, 10) : PRESET_CLIENT_OPTIONS),
    [hasOverflowPresets],
  );
  const overflowPresets = useMemo(
    () => (hasOverflowPresets ? PRESET_CLIENT_OPTIONS.slice(10) : []),
    [hasOverflowPresets],
  );
  const isSelectedInOverflow = useMemo(
    () => Boolean(selectedPreset && overflowPresets.some((p) => p.id === selectedPreset)),
    [selectedPreset, overflowPresets],
  );

  const selectedPresetMeta = selectedPreset ? findPresetClient(selectedPreset) : null;
  const displayInputValue = selectedPresetMeta ? selectedPresetMeta.name : newName;

  const handleClearPreset = () => {
    setSelectedPreset(null);
    setNameError(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const openMoreHover = () => {
    clearTimeout(moreHoverTimerRef.current);
    setMoreOpen(true);
  };

  const closeMoreHover = () => {
    clearTimeout(moreHoverTimerRef.current);
    moreHoverTimerRef.current = setTimeout(() => {
      setMoreOpen(false);
    }, 130);
  };

  const handleSubmit = async () => {
    if (createState === 'loading' || createState === 'success') return;
    const cleanName = selectedPresetMeta ? selectedPresetMeta.name : newName.trim();
    if (!cleanName) {
      setNameError(t('tokens.page.nameRequired'));
      return;
    }
    if (cleanName.toLowerCase() === 'default') {
      setNameError(t('tokens.page.nameReserved'));
      return;
    }
    const exists = existingTokens.some(
      (tok) => tok.name.trim().toLowerCase() === cleanName.toLowerCase(),
    );
    if (exists) {
      setNameError(t('tokens.page.nameExists', { name: cleanName }));
      return;
    }

    setNameError(null);
    await onSubmit({
      name: cleanName,
      clientKind: selectedPresetMeta ? selectedPresetMeta.id : undefined,
      color: newColor,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(92vw,480px)] max-w-[480px] overflow-visible px-6 py-5">
        <DialogHeader>
          <DialogTitle>{t('tokens.page.createDialogTitle')}</DialogTitle>
        </DialogHeader>

        <div className="w-full space-y-4 pt-0.5">
          <div className="space-y-1.5">
            <Label htmlFor="new-token-client-name" required>
              {t('tokens.page.clientNameLabel')}
            </Label>
            <div className="relative">
              {selectedPresetMeta && (
                <span className="pointer-events-none absolute top-1/2 left-2.5 flex -translate-y-1/2 items-center text-foreground">
                  <ClientIcon id={selectedPresetMeta.id} className="size-4" />
                </span>
              )}
              <Input
                id="new-token-client-name"
                ref={inputRef}
                value={displayInputValue}
                error={Boolean(nameError)}
                disabled={Boolean(selectedPresetMeta)}
                onChange={(e) => {
                  if (!selectedPresetMeta) {
                    setNewName(e.target.value);
                    if (nameError) setNameError(null);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    void handleSubmit();
                  }
                }}
                placeholder={t('tokens.page.clientNamePlaceholder')}
                className={cn(
                  'w-full rounded-[8px]',
                  selectedPresetMeta
                    ? 'border-border bg-muted pl-8 pr-8 font-medium text-ink-2 disabled:cursor-not-allowed disabled:opacity-100'
                    : 'bg-card',
                )}
              />
              {selectedPresetMeta && (
                <button
                  type="button"
                  aria-label={t('tokens.page.clearPresetAria')}
                  onClick={handleClearPreset}
                  className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 after:absolute after:-inset-1 after:content-['']"
                >
                  <X weight="bold" className="size-3.5" />
                </button>
              )}
            </div>
            <FieldError message={nameError} />
          </div>

          <div className="space-y-1.5">
            <Label>{t('tokens.page.clientLabel')}</Label>
            <div
              className="relative grid w-full grid-cols-11 gap-2"
              role="group"
              aria-label={t('tokens.page.clientIconsAria')}
            >
              {primaryPresets.map((preset) => {
                const active = selectedPreset === preset.id;
                return (
                  <Tooltip
                    key={preset.id}
                    content={
                      active
                        ? t('tokens.page.presetSelectedTip', { name: preset.name })
                        : preset.name
                    }
                    side="top"
                    sideOffset={5}
                  >
                    <button
                      type="button"
                      aria-label={preset.name}
                      aria-pressed={active}
                      data-preset-client={preset.id}
                      onClick={() => {
                        if (active) {
                          handleClearPreset();
                        } else {
                          setSelectedPreset(preset.id);
                          setNameError(null);
                        }
                      }}
                      className={cn(
                        'grid h-8 w-full cursor-pointer place-items-center rounded-[7px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
                        active
                          ? 'border-foreground bg-foreground/[0.08] text-foreground dark:bg-white/[0.12]'
                          : 'border-border bg-card text-foreground/85 hover:border-border-strong hover:bg-card-subtle hover:text-foreground',
                      )}
                    >
                      <ClientIcon id={preset.id} className="size-4" />
                    </button>
                  </Tooltip>
                );
              })}

              {hasOverflowPresets && (
                <>
                  <button
                    ref={moreBtnRef}
                    type="button"
                    aria-label={t('tokens.page.moreClientsAria')}
                    aria-expanded={moreOpen}
                    onMouseEnter={openMoreHover}
                    onMouseLeave={closeMoreHover}
                    onClick={() => setMoreOpen((prev) => !prev)}
                    className={cn(
                      'grid h-8 w-full cursor-pointer place-items-center rounded-[7px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
                      isSelectedInOverflow
                        ? 'border-foreground bg-foreground/[0.08] text-foreground dark:bg-white/[0.12]'
                        : moreOpen
                          ? 'border-border-strong bg-card-subtle text-foreground'
                          : 'border-border bg-card text-ink-2 hover:border-border-strong hover:bg-card-subtle hover:text-foreground',
                    )}
                  >
                    {isSelectedInOverflow && selectedPresetMeta ? (
                      <ClientIcon id={selectedPresetMeta.id} className="size-4" />
                    ) : (
                      <DotsThree weight="bold" className="size-4" />
                    )}
                  </button>

                  <AnimatePresence onExitComplete={() => setMoreCoords(null)}>
                    {moreOpen && (
                      <motion.div
                        key="overflow-client-panel"
                        ref={morePanelRef}
                        role="menu"
                        aria-label={t('tokens.page.otherClientsAria')}
                        onMouseEnter={openMoreHover}
                        onMouseLeave={closeMoreHover}
                        {...getPopoverMotionProps(reduce, Boolean(moreCoords))}
                        style={{
                          position: 'absolute',
                          left: moreCoords ? `${moreCoords.x}px` : undefined,
                          right: moreCoords ? undefined : 0,
                          top: moreCoords ? `${moreCoords.y}px` : 'calc(100% + 6px)',
                          visibility: moreCoords ? 'visible' : 'hidden',
                          transformOrigin: resolvePopoverTransformOrigin(
                            moreCoords?.placement ?? 'bottom-end',
                          ),
                        }}
                        className={OVERFLOW_CLIENT_PANEL_CLASS}
                      >
                        <div className="grid grid-cols-3 gap-1">
                          {overflowPresets.map((preset) => {
                            const active = selectedPreset === preset.id;
                            return (
                              <button
                                key={preset.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={active}
                                onClick={() => {
                                  if (active) {
                                    handleClearPreset();
                                  } else {
                                    setSelectedPreset(preset.id);
                                    setNameError(null);
                                  }
                                  setMoreOpen(false);
                                }}
                                className={cn(
                                  'flex cursor-pointer items-center gap-1.5 rounded-[6px] border px-2 py-1.5 text-left text-[0.71875rem] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
                                  active
                                    ? 'border-foreground bg-foreground/[0.08] font-semibold text-foreground dark:bg-white/[0.12]'
                                    : 'border-transparent bg-transparent font-medium text-ink-2 hover:border-border hover:bg-surface-hover hover:text-foreground',
                                )}
                              >
                                <ClientIcon id={preset.id} className="size-3.5 shrink-0" />
                                <span className="truncate">{preset.name}</span>
                              </button>
                            );
                          })}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </>
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label>{t('tokens.page.colorLabel')}</Label>
              <RouteColorPreviewTag
                color={newColor}
                label={displayInputValue.trim() || t('tokens.page.previewFallback')}
              />
            </div>
            <RouteColorPicker value={newColor} onChange={setNewColor} />
          </div>
        </div>

        <DialogFooter className="pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            className="rounded-[8px]"
          >
            {t('common.cancel')}
          </Button>
          <StatefulButton
            size="sm"
            state={createState}
            loadingText={t('tokens.page.saving')}
            successText={t('tokens.page.saved')}
            errorText={t('tokens.page.failed')}
            onClick={() => void handleSubmit()}
            className="rounded-[8px] px-4"
          >
            {t('tokens.page.generateBtn')}
          </StatefulButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
