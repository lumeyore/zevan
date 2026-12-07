/** 判断元素是否挂载了隔离的飞行态双槽子节点 */
export function hasFlightSlot(el: HTMLElement | null | undefined): boolean {
  if (!el || typeof el.querySelector !== 'function') return false;
  return Boolean(el.querySelector('[data-flight-base]') && el.querySelector('[data-flight-live]'));
}

/** 写入飞行态临时文本而不修改 React 管理的基线子节点 */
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

/** 清理飞行态临时文本并恢复 React 管理的基线子节点 */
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
