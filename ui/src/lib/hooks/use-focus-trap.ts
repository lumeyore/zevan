'use client';

import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react';
import { cycleTab, focusFirstIn } from '@/lib/focusable';
import { inLayerAbove, type Layer, openLayer, ownsEscape, trapAbove } from '@/lib/layers';

export interface FocusTrapOptions {
  /** Called on Escape while this is the innermost open layer. */
  onEscape?: () => void;
}

/** Check whether target node resides in an independent modal or focus guard outside the current panel */
export function isExternalDialogNode(panel: HTMLElement | null, target: Node | null): boolean {
  if (!panel || !target) return false;
  const element =
    'closest' in target && typeof target.closest === 'function'
      ? (target as Element)
      : target.parentElement;
  const dialog = element?.closest(
    '[role="dialog"], [role="alertdialog"], [data-radix-focus-guard]',
  );
  return Boolean(dialog && dialog !== panel && !panel.contains(dialog));
}

/** Check whether the current focus trap should reclaim focus moving to target */
export function shouldPullFocusBack(
  panel: HTMLElement | null,
  layer: Layer,
  target: Node | null,
): boolean {
  if (!panel || !target) return false;
  if (panel.closest('[inert]') || panel.contains(target)) return false;
  if (inLayerAbove(layer, target) || trapAbove(layer)) return false;
  if (isExternalDialogNode(panel, target)) return false;
  return true;
}

/**
 * Moves focus into `panel` when `open` turns true, keeps Tab cycling inside it,
 * pulls focus back if it lands outside, and returns focus to whatever held it
 * before opening once `open` turns false.
 *
 * Layers opened on top (a menu portaled out of a drawer, a sheet opened from
 * it) keep focus and Escape until they close: see `lib/layers.ts`.
 *
 * For overlays rendered in place, where `useModalScope` cannot inert the rest
 * of the page. Pass `open` rather than presence: an exiting panel is already
 * inert through `PresenceGate`, so the trap releases with the same commit.
 * Give the panel `tabIndex={-1}` so it can take focus when it holds nothing
 * focusable.
 */
export function useFocusTrap(
  open: boolean,
  panel: RefObject<HTMLElement | null>,
  { onEscape }: FocusTrapOptions = {},
) {
  const escapeRef = useRef(onEscape);
  useLayoutEffect(() => {
    escapeRef.current = onEscape;
  });

  useEffect(() => {
    if (!open || !panel.current) return;
    const layer: Layer = {
      contains: (target) => Boolean(panel.current?.contains(target)),
      traps: true,
      get escape() {
        return Boolean(escapeRef.current);
      },
    };
    const closeLayer = openLayer(layer);
    const returnFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!panel.current.contains(document.activeElement)) focusFirstIn(panel.current);

    let restoring = false;
    const onFocus = (event: FocusEvent) => {
      if (restoring) return;
      const target = event.target;
      if (!(target instanceof Node) || !panel.current) return;
      if (!shouldPullFocusBack(panel.current, layer, target)) return;
      restoring = true;
      try {
        focusFirstIn(panel.current);
      } finally {
        restoring = false;
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!escapeRef.current || !ownsEscape(layer, event)) return;
        event.preventDefault();
        escapeRef.current();
        return;
      }
      const active = document.activeElement;
      if (
        event.defaultPrevented ||
        trapAbove(layer) ||
        (active && (inLayerAbove(layer, active) || isExternalDialogNode(panel.current, active)))
      ) {
        return;
      }
      cycleTab(event, panel.current);
    };
    document.addEventListener('focusin', onFocus);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('keydown', onKey);
      closeLayer();
      if (returnFocus?.isConnected && !returnFocus.closest('[inert]'))
        returnFocus.focus({ preventScroll: true });
    };
  }, [open, panel]);
}
