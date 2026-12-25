/**
 * A page for tests of what is drawn and when: the whole app can be mounted on it. It keeps a tree of elements, the focus, and
 * what listens where. It lays nothing out and paints nothing.
 *
 * React tells it which components each change drew. It does so only if it finds this page's hook when it is loaded, so a test
 * imports this before anything that imports React.
 */

type Listener = (event: unknown) => void;

const nothing = (): void => {};

class LiveNode {
  parentNode: LiveElement | null = null;
  childNodes: LiveNode[] = [];
  constructor(readonly nodeType: number, readonly nodeName: string, public nodeValue: string | null = null) {}
  get ownerDocument(): unknown { return document; }
  get parentElement(): LiveElement | null { return this.parentNode; }
  get firstChild(): LiveNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): LiveNode | null { return this.childNodes.at(-1) ?? null; }
  get isConnected(): boolean { return (this as LiveNode) === body || this.parentNode?.isConnected === true; }
  get textContent(): string { return this.nodeValue ?? this.childNodes.map((child) => child.textContent).join(""); }
  set textContent(text: string) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (text) this.appendChild(new LiveNode(3, "#text", text));
  }
  appendChild<T extends LiveNode>(child: T): T { return this.insertBefore(child, null); }
  insertBefore<T extends LiveNode>(child: T, before: LiveNode | null): T {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this as unknown as LiveElement;
    return child;
  }
  removeChild<T extends LiveNode>(child: T): T {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    // As in a browser, the focus does not outlive the element that had it.
    if (child.contains(focused)) focused = body;
    return child;
  }
  contains(other: LiveNode | null): boolean {
    for (let at = other; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
}

export class LiveElement extends LiveNode {
  readonly tagName: string;
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, unknown> = { setProperty: nothing, removeProperty: nothing };
  readonly classList = { add: nothing, remove: nothing };
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Set<Listener>>();
  value = "";
  scrollTop = 0;
  constructor(tag: string, readonly namespaceURI = "http://www.w3.org/1999/xhtml") {
    super(1, tag.toUpperCase());
    this.tagName = this.nodeName;
  }
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  addEventListener(type: string, listener: Listener): void { this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener)); }
  removeEventListener(type: string, listener: Listener): void { this.listeners.get(type)?.delete(listener); }
  hears(type: string, event: object): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, preventDefault: nothing, stopPropagation: nothing, ...event });
  }
  focus(): void {
    if (focused === this || !this.isConnected) return;
    focused = this;
    host.hears("focusin", { target: this });
  }
  /** Every element under this one, in the order of the page. */
  all(): LiveElement[] { return this.childNodes.flatMap((child) => (child instanceof LiveElement ? [child, ...child.all()] : [])); }
  get options(): LiveElement[] { return this.all().filter(({ tagName }) => tagName === "OPTION"); }
  get selectionStart(): number { return 0; }
  get clientHeight(): number { return 0; }
  get scrollHeight(): number { return 0; }
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  getContext(): null { return null; }
  closest(): null { return null; }
  querySelector(): null { return null; }
  scrollIntoView(): void {}
  setSelectionRange(): void {}
}

const listens = { addEventListener: nothing, removeEventListener: nothing };
const root = new LiveElement("html");
const body = root.appendChild(new LiveElement("body"));
let focused: LiveElement = body;
/** Where a test mounts what it is about. */
export const host = body.appendChild(new LiveElement("div"));

const document = {
  ...listens,
  // React looks for it to find out whether a field reports what is typed. Without it, React would watch fields as in very old browsers.
  oninput: null,
  nodeType: 9, nodeName: "#document", visibilityState: "visible", documentElement: root, body, hasFocus: () => true,
  get activeElement() { return focused; },
  contains: (node: LiveNode) => root.contains(node),
  createElement: (tag: string) => new LiveElement(tag),
  createElementNS: (space: string, tag: string) => new LiveElement(tag, space),
  createTextNode: (text: string) => new LiveNode(3, "#text", text),
};
const window = {
  ...listens,
  document, innerWidth: 1500, innerHeight: 900, devicePixelRatio: 1, location: { hash: "", hostname: "127.0.0.1", protocol: "http:" },
  matchMedia: () => ({ matches: false, ...listens }),
  localStorage: { getItem: () => null },
  // Looked up when they are called, so that a test can put its own clock in their place.
  setTimeout: (run: () => void, ms?: number) => setTimeout(run, ms), clearTimeout: (id: NodeJS.Timeout) => clearTimeout(id),
  setInterval: (run: () => void, ms?: number) => setInterval(run, ms), clearInterval: (id: NodeJS.Timeout) => clearInterval(id),
  HTMLIFrameElement: class {},
};
class Observer {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

interface Fiber {
  flags: number;
  type: { name?: string; displayName?: string; type?: Fiber["type"]; render?: Fiber["type"] } | string | null;
  child: Fiber | null;
  sibling: Fiber | null;
  alternate: Fiber | null;
}

let commits = 0;
const drawings = new Set<string>();

/** Writes down the components that ran. React marks them, for its developer tools, with the first flag of their fiber. */
function noteDrawings(now: Fiber, before: Fiber | null): void {
  if (now === before) return;
  if (now.type && typeof now.type !== "string" && now.flags & 1) drawings.add(nameOf(now.type));
  if (before && now.child === before.child) return;
  for (let child = now.child; child; child = child.sibling) noteDrawings(child, child.alternate);
}
function nameOf(type: Fiber["type"]): string {
  if (!type || typeof type === "string") return "anonymous";
  return type.displayName || type.name || nameOf(type.type ?? type.render ?? null);
}

for (const [name, value] of Object.entries({
  window, document, localStorage: window.localStorage,
  Node: LiveNode, Element: LiveElement, HTMLElement: LiveElement, SVGElement: class {},
  HTMLTextAreaElement: class {}, HTMLInputElement: class {}, HTMLFormElement: class {}, HTMLIFrameElement: window.HTMLIFrameElement,
  ResizeObserver: Observer, MutationObserver: Observer, IntersectionObserver: Observer,
  getComputedStyle: () => ({ overflow: "visible", overflowY: "visible" }), requestAnimationFrame: (): number => 0, cancelAnimationFrame: nothing,
  __REACT_DEVTOOLS_GLOBAL_HOOK__: {
    supportsFiber: true,
    inject: () => 1,
    onCommitFiberRoot: (_: number, { current }: { current: Fiber }) => {
      commits += 1;
      noteDrawings(current, current.alternate);
    },
  },
})) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

/** Waits until React has nothing left to do: the event loop has gone round a few times, and nothing has been drawn. */
export async function settled(): Promise<void> {
  for (let seen = -1; seen !== commits;) {
    seen = commits;
    for (let n = 0; n < 5; n += 1) await new Promise((resolve) => setImmediate(resolve));
  }
}

/** The names of the components that React draws while `change` happens and until it has come to rest. */
export async function drawnBy(change: () => unknown): Promise<string[]> {
  await settled();
  drawings.clear();
  await change();
  await settled();
  return [...drawings];
}

/** The element that has the focus. */
export const focus = (): LiveElement => focused;

/** The first element on the page with this attribute. */
export function element(attribute: string, value: string): LiveElement {
  const found = body.all().find((one) => one.getAttribute(attribute) === value);
  if (!found) throw new Error(`no element with ${attribute}="${value}" on the page`);
  return found;
}

/** The text on the page, or in one element, with its white space evened out. */
export const words = (at: LiveNode = body): string => at.childNodes.map((child) => child.nodeValue ?? words(child)).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();

/** Presses a key in the element that has the focus. */
export function press(key: string): void {
  host.hears("keydown", { target: focused, key, bubbles: true, cancelable: true });
}
