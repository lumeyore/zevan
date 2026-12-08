/** Check whether an element contains isolated dual flight-slot children */
export function hasFlightSlot(el: HTMLElement | null | undefined): boolean {
  if (!el || typeof el.querySelector !== 'function') return false;
  return Boolean(el.querySelector('[data-flight-base]') && el.querySelector('[data-flight-live]'));
}

/** Write transient flight text without mutating React-managed baseline children */
export function setFlightSlotText(el: HTMLElement | null | undefined, text: string): void {
  if (!el) return;
  if (typeof el.querySelector === 'function') {
    const base = el.querySelector<HTMLElement>('[data-flight-base]');
    const live = el.querySelector<HTMLElement>('[data-flight-live]');
    if (base && live) {
      base.style.display = 'none';
      live.style.display = '';
      live.textContent = text;
      return;
    }
  }
  el.textContent = text;
}

/** Clear transient flight text and restore React-managed baseline children */
export function clearFlightSlotText(
  el: HTMLElement | null | undefined,
  fallbackText?: string,
): void {
  if (!el) return;
  if (typeof el.querySelector === 'function') {
    const base = el.querySelector<HTMLElement>('[data-flight-base]');
    const live = el.querySelector<HTMLElement>('[data-flight-live]');
    if (base && live) {
      live.textContent = '';
      live.style.display = 'none';
      base.style.display = '';
      return;
    }
  }
  if (fallbackText !== undefined) {
    el.textContent = fallbackText;
  }
}
