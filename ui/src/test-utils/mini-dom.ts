/**
 * Lightweight test MiniDOM for running React 19 createRoot and canvas regression tests in Vitest Node
 */

const noop = () => {};

function addListener(map: Map<string, Set<EventListener>>, type: string, fn: EventListener) {
  const set = map.get(type) ?? new Set<EventListener>();
  set.add(fn);
  map.set(type, set);
}

export class MiniStyle {
  [key: string]: unknown;
  display = '';
  colorScheme = '';
  borderColor = '';
  background = '';
  backgroundColor = '';
  color = '';
  boxShadow = '';
  opacity = '';
  transform = '';

  setProperty(name: string, value: string): void {
    this[name] = value;
  }
  getPropertyValue(name: string): string {
    return typeof this[name] === 'string' ? (this[name] as string) : '';
  }
  removeProperty(name: string): string {
    const prev = this.getPropertyValue(name);
    delete this[name];
    return prev;
  }
}

export class MiniNode {
  nodeType: number;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;
  private _textValue = '';

  constructor(nodeType: number, ownerDocument: MiniDocument, textValue = '') {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this._textValue = textValue;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get nodeValue(): string | null {
    return this.nodeType === 3 || this.nodeType === 8 ? this._textValue : null;
  }
  set nodeValue(val: string | null) {
    this._textValue = val ?? '';
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._textValue;
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(val: string | null) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._textValue = val ?? '';
      return;
    }
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    const str = val ?? '';
    if (str.length > 0) {
      const textNode = this.ownerDocument.createTextNode(str);
      textNode.parentNode = this;
      this.childNodes.push(textNode);
    }
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, refNode: MiniNode | null): T {
    if (!refNode) return this.appendChild(child);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) {
      throw new Error(
        "Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.",
      );
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(this.childNodes.indexOf(refNode), 0, child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx < 0) {
      throw new Error(
        "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
      );
    }
    this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  contains(other: unknown): boolean {
    let cur = other as MiniNode | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

export interface MiniDomOptions {
  rafMode?: 'manual' | 'timeout' | 'noop';
  storageInit?: Record<string, string>;
  prefersDark?: boolean;
  matchMediaDefault?: boolean;
  canvasContext?: boolean;
  rect?: Partial<DOMRect>;
}

const DEFAULT_RECT: DOMRect = {
  x: 20,
  y: 20,
  left: 20,
  top: 20,
  right: 780,
  bottom: 340,
  width: 760,
  height: 320,
  toJSON: () => ({}),
} as DOMRect;

export class MiniElement extends MiniNode {
  tagName: string;
  nodeName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style = new MiniStyle();
  dataset: Record<string, string> = {};
  className = '';
  title = '';
  disabled = false;
  type = '';
  value = '';
  private _defaultValue = '';
  tabIndex = 0;
  width = 0;
  height = 0;
  scrollWidth = 300;
  clientWidth = 300;
  clientTop = 0;
  clientLeft = 0;
  scrollLeft = 0;
  offsetLeft = 0;
  offsetTop = 0;
  offsetWidth = 80;
  offsetHeight = 120;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(tagName: string, ownerDocument: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, ownerDocument);
    this.tagName = ns === 'http://www.w3.org/1999/xhtml' ? tagName.toUpperCase() : tagName;
    this.nodeName = this.tagName;
    this.namespaceURI = ns;
  }

  get defaultValue(): string {
    return this._defaultValue;
  }

  set defaultValue(val: string) {
    this._defaultValue = String(val ?? '');
    this.value = this._defaultValue;
  }

  get classList() {
    const mutate = (fn: (set: Set<string>) => void) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      fn(set);
      this.className = Array.from(set).join(' ');
    };
    return {
      add: (...tokens: string[]) =>
        mutate((s) => {
          for (const t of tokens) s.add(t);
        }),
      remove: (...tokens: string[]) =>
        mutate((s) => {
          for (const t of tokens) s.delete(t);
        }),
      toggle: (token: string, force?: boolean) => {
        let next = false;
        mutate((s) => {
          next = force ?? !s.has(token);
          if (next) s.add(token);
          else s.delete(token);
        });
        return next;
      },
      contains: (token: string) => this.className.split(/\s+/).includes(token),
    };
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'class') this.className = str;
    if (name === 'title') this.title = str;
    if (name === 'value') this.value = str;
    if (name === 'disabled') this.disabled = true;
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'class') this.className = '';
    if (name === 'title') this.title = '';
    if (name === 'disabled') this.disabled = false;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  getAttributeNames(): string[] {
    return Array.from(this.attributes.keys());
  }

  get children(): MiniElement[] {
    return this.childNodes.filter((node): node is MiniElement => node instanceof MiniElement);
  }

  addEventListener(type: string, listener: EventListener): void {
    addListener(this.listeners, type, listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(ev: {
    type: string;
    bubbles?: boolean;
    target?: unknown;
    currentTarget?: unknown;
  }): boolean {
    const eventObj = {
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
      _stopped: false,
      ...ev,
      target: ev.target ?? this,
      currentTarget: this as unknown,
    };
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur instanceof MiniElement) {
        eventObj.currentTarget = cur;
        const set = cur.listeners.get(eventObj.type);
        if (set) {
          for (const listener of Array.from(set)) {
            listener(eventObj as unknown as Event);
          }
        }
      }
      if (!eventObj.bubbles || eventObj._stopped) break;
      cur = cur.parentNode;
    }
    return !eventObj.defaultPrevented;
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', bubbles: true });
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  closest(): null {
    return null;
  }

  getBoundingClientRect(): DOMRect {
    return this.ownerDocument.rect;
  }

  getContext(type: string): CanvasRenderingContext2D | null {
    if (!this.ownerDocument.canvasContext || type !== '2d') return null;
    return {
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      setTransform: noop,
      clearRect: noop,
      save: noop,
      restore: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      bezierCurveTo: noop,
      closePath: noop,
      arc: noop,
      createLinearGradient: () => ({ addColorStop: noop }),
      setLineDash: noop,
      stroke: noop,
      fill: noop,
    } as unknown as CanvasRenderingContext2D;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string, out: MiniElement[] = []): MiniElement[] {
    const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector.trim());
    for (const child of this.childNodes) {
      if (!(child instanceof MiniElement)) continue;
      if (attrMatch && child.hasAttribute(attrMatch[1])) out.push(child);
      child.querySelectorAll(selector, out);
    }
    return out;
  }

  findAll(predicate: (el: MiniElement) => boolean, out: MiniElement[] = []): MiniElement[] {
    if (predicate(this)) out.push(this);
    for (const child of this.childNodes) {
      if (child instanceof MiniElement) child.findAll(predicate, out);
    }
    return out;
  }

  findFirst(predicate: (el: MiniElement) => boolean): MiniElement | null {
    return this.findAll(predicate)[0] ?? null;
  }
}

export class MiniDocument extends MiniNode {
  documentElement: MiniElement;
  head: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null = null;
  hidden = false;
  visibilityState = 'visible';
  defaultView: Record<string, unknown> | null = null;
  listeners = new Map<string, Set<EventListener>>();
  rect: DOMRect;
  canvasContext: boolean;

  constructor(rect: DOMRect, canvasContext: boolean) {
    super(9, null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.rect = rect;
    this.canvasContext = canvasContext;
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createElementNS(ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this, ns);
  }
  createTextNode(text: string): MiniNode {
    return new MiniNode(3, this, text);
  }
  createComment(text: string): MiniNode {
    return new MiniNode(8, this, text);
  }
  getElementById(): null {
    return null;
  }
  addEventListener(type: string, listener: EventListener): void {
    addListener(this.listeners, type, listener);
  }
  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchVisibility(hidden: boolean): void {
    this.hidden = hidden;
    this.visibilityState = hidden ? 'hidden' : 'visible';
    for (const fn of this.listeners.get('visibilitychange') ?? []) {
      fn({ type: 'visibilitychange' } as Event);
    }
  }
}

export function installMiniDom(options: MiniDomOptions = {}) {
  const {
    rafMode = 'manual',
    storageInit = {},
    prefersDark = false,
    matchMediaDefault = false,
    canvasContext = true,
    rect: rectOverride,
  } = options;

  const rect = { ...DEFAULT_RECT, ...rectOverride } as DOMRect;
  const doc = new MiniDocument(rect, canvasContext);
  const storage = new Map<string, string>(Object.entries(storageInit));
  const rafCallbacks = new Map<number, FrameRequestCallback>();
  const timeoutRafs = new Set<ReturnType<typeof setTimeout>>();
  const winListeners = new Map<string, Set<EventListener>>();
  const themeMediaListeners = new Set<(ev: MediaQueryListEvent) => void>();
  let nextRafId = 1;
  let cancelledRafCount = 0;
  let resizeObserversAlive = 0;
  let darkMediaMatches = prefersDark;

  class MockResizeObserver {
    observe(): void {
      resizeObserversAlive += 1;
    }
    disconnect(): void {
      resizeObserversAlive = Math.max(0, resizeObserversAlive - 1);
    }
  }

  class MiniIframe {}

  const localStorageStub = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, val: string) => {
      storage.set(key, String(val));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  };
  const stubComputedStyle = () => ({ direction: 'ltr' });

  const requestAnimationFrame =
    rafMode === 'noop'
      ? () => 1
      : rafMode === 'timeout'
        ? (cb: FrameRequestCallback) => {
            const id = setTimeout(() => {
              timeoutRafs.delete(id);
              cb(Date.now());
            }, 0);
            timeoutRafs.add(id);
            return id as unknown as number;
          }
        : (cb: FrameRequestCallback) => {
            const id = nextRafId++;
            rafCallbacks.set(id, cb);
            return id;
          };

  const cancelAnimationFrame =
    rafMode === 'noop'
      ? () => {}
      : rafMode === 'timeout'
        ? (id: number) => {
            const timer = id as unknown as ReturnType<typeof setTimeout>;
            timeoutRafs.delete(timer);
            clearTimeout(timer);
          }
        : (id: number) => {
            if (rafCallbacks.delete(id)) cancelledRafCount += 1;
          };

  const win: Record<string, unknown> = {
    document: doc,
    devicePixelRatio: 1,
    navigator: { userAgent: 'vitest' },
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIframe,
    SVGElement: MiniElement,
    Element: MiniElement,
    Node: MiniNode,
    Event: class {},
    localStorage: localStorageStub,
    getComputedStyle: stubComputedStyle,
    scrollY: 0,
    scrollTo: () => {},
    matchMedia: (query: string) => ({
      matches: query.includes('dark') ? darkMediaMatches : matchMediaDefault,
      media: query,
      addEventListener: (_type: string, fn: (ev: MediaQueryListEvent) => void) => {
        if (query.includes('dark')) themeMediaListeners.add(fn);
      },
      removeEventListener: (_type: string, fn: (ev: MediaQueryListEvent) => void) => {
        themeMediaListeners.delete(fn);
      },
    }),
    requestAnimationFrame,
    cancelAnimationFrame,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (type: string, listener: EventListener) =>
      addListener(winListeners, type, listener),
    removeEventListener: (type: string, listener: EventListener) => {
      winListeners.get(type)?.delete(listener);
    },
  };
  doc.defaultView = win;

  const patch: Record<string, unknown> = {
    window: win,
    document: doc,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIframe,
    SVGElement: MiniElement,
    ResizeObserver: MockResizeObserver,
    getComputedStyle: stubComputedStyle,
    localStorage: localStorageStub,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const g = globalThis as Record<string, unknown>;
  const saved: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) {
    saved[key] = g[key];
  }
  Object.assign(g, patch);

  const flushRaf = (timestamp: number) => {
    const batch = Array.from(rafCallbacks.entries());
    rafCallbacks.clear();
    for (const [, cb] of batch) cb(timestamp);
  };

  const setSystemDark = (dark: boolean) => {
    darkMediaMatches = dark;
    for (const fn of themeMediaListeners) fn({ matches: dark } as MediaQueryListEvent);
  };

  const cleanup = () => {
    rafCallbacks.clear();
    for (const id of timeoutRafs) clearTimeout(id);
    timeoutRafs.clear();
    Object.assign(g, saved);
  };

  return {
    doc,
    win,
    flushRaf,
    setSystemDark,
    pendingRafCount: () => rafCallbacks.size,
    cancelledRafCount: () => cancelledRafCount,
    resizeObserversAlive: () => resizeObserversAlive,
    visibilityListenerCount: () => doc.listeners.get('visibilitychange')?.size ?? 0,
    cleanup,
  };
}
