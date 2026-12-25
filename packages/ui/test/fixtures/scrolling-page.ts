/**
 * A page for tests of what scrolls: as much of a browser as React and a thread's transcript need, and no more. It keeps a
 * tree of elements, and it lays out, reports sizes and positions, and paints in the order that a browser does.
 *
 * The thread's column is COLUMN px high. What lies below the transcript takes `composer` of it, the transcript gets the
 * rest. Every piece of text in the transcript is a line of LINE px.
 *
 * The engines differ in when they put the position back because there is less left to scroll (seen in Chromium 159 and
 * WebKitGTK 2.52.6). Chromium looks at the page as it is painted. WebKit does it in every layout: also in one that a script
 * asks for in the middle of a change, and in one that still lacks what is new on the page, which it often makes first.
 */

export type Engine = "Chromium" | "WebKit";

const COLUMN = 800;
const LINE = 24;
/** What lies below the transcript while the composer has one line of text and nothing else is open. */
const SHORT = 120;

type Listener = (event: unknown) => void;

class PageNode {
  parentNode: PageElement | null = null;
  childNodes: PageNode[] = [];
  constructor(protected readonly page: ScrollingPage, readonly nodeType: number, readonly nodeName: string, public nodeValue: string | null = null) {}
  get ownerDocument(): unknown { return this.page.document; }
  get parentElement(): PageElement | null { return this.parentNode; }
  get firstChild(): PageNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): PageNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): PageNode | null { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
  get textContent(): string { return this.nodeValue ?? this.childNodes.map((child) => child.textContent).join(""); }
  set textContent(text: string) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (text) this.appendChild(new PageNode(this.page, 3, "#text", text));
  }
  appendChild<T extends PageNode>(child: T): T { return this.insertBefore(child, null); }
  insertBefore<T extends PageNode>(child: T, before: PageNode | null): T {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this as unknown as PageElement;
    this.page.changes += 1;
    return child;
  }
  removeChild<T extends PageNode>(child: T): T {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    this.page.changes += 1;
    return child;
  }
  contains(other: PageNode | null): boolean {
    for (let at = other; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  /** Every node under this one, in the order of the page. */
  all(found: PageNode[] = []): PageNode[] {
    for (const child of this.childNodes) {
      found.push(child);
      child.all(found);
    }
    return found;
  }
}

class PageElement extends PageNode {
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly tagName: string;
  readonly style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Set<Listener>>();
  constructor(page: ScrollingPage, tag: string) {
    super(page, 1, tag.toUpperCase());
    this.tagName = this.nodeName;
  }
  get className(): string { return this.attributes.get("class") ?? ""; }
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  addEventListener(type: string, listener: Listener): void { this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener)); }
  removeEventListener(type: string, listener: Listener): void { this.listeners.get(type)?.delete(listener); }
  hears(type: string): void { for (const listener of this.listeners.get(type) ?? []) listener({ type, target: this }); }
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  get clientHeight(): number { return this.page.ask(this).height; }
  get offsetHeight(): number { return this.page.ask(this).height; }
  get scrollHeight(): number { return this.page.ask(this).range; }
  get scrollTop(): number { return this.page.ask(this).position; }
  set scrollTop(to: number) { this.page.scrollTo(this, to); }
}

class PageResizeObserver {
  readonly told = new Map<PageElement, number>();
  constructor(readonly callback: (entries: Array<{ target: PageElement; contentRect: { height: number } }>) => void) { ScrollingPage.current?.observers.push(this); }
  observe(target: PageElement): void { this.told.set(target, 0); }
  unobserve(target: PageElement): void { this.told.delete(target); }
  disconnect(): void { this.told.clear(); }
}

const px = (value: unknown): number | null => (typeof value === "string" && value.endsWith("px") ? parseFloat(value) : null);

export class ScrollingPage {
  static current: ScrollingPage | null = null;
  /** The height of what lies below the transcript. */
  composer = SHORT;
  /** How often the tree has changed, so that it is only searched again when it has. */
  changes = 0;
  readonly document: Record<string, unknown>;
  readonly host: PageElement;
  readonly observers: PageResizeObserver[] = [];
  private position = 0;
  private scrolled = false;
  private clock = 0;
  private frames: Array<(now: number) => void> = [];
  private laidOut = new Set<PageNode>();
  /** The composer without what is new in it, until it has been laid out once. */
  private composerAtFirst: number | null = null;
  private readonly before = new Map<string, PropertyDescriptor | undefined>();

  constructor(readonly engine: Engine) {
    ScrollingPage.current = this;
    const nothing = () => {};
    this.document = { nodeType: 9, nodeName: "#document", addEventListener: nothing, removeEventListener: nothing, activeElement: null, visibilityState: "visible" };
    const make = (tag: string) => new PageElement(this, tag);
    Object.assign(this.document, {
      createElement: make,
      createElementNS: (_: string, tag: string) => make(tag),
      createTextNode: (text: string) => new PageNode(this, 3, "#text", text),
      documentElement: make("html"),
      body: make("body"),
    });
    this.host = make("div");
    const window: Record<string, unknown> = {
      document: this.document, addEventListener: nothing, removeEventListener: nothing, HTMLIFrameElement: class {}, innerHeight: COLUMN,
      matchMedia: () => ({ matches: false, addEventListener: nothing, removeEventListener: nothing }), setInterval: () => 0, clearInterval: nothing, setTimeout, clearTimeout,
    };
    this.document["defaultView"] = window;
    const requestAnimationFrame = (frame: (now: number) => void) => this.frames.push(frame);
    this.stand({
      window, document: this.document, requestAnimationFrame, cancelAnimationFrame: nothing, ResizeObserver: PageResizeObserver,
      getComputedStyle: () => ({ scrollBehavior: "auto", overflow: "auto" }), performance: { now: () => this.clock },
    });
  }

  /** Puts the globals back as they were. */
  close(): void {
    for (const [name, was] of this.before) {
      if (was) Object.defineProperty(globalThis, name, was);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    ScrollingPage.current = null;
  }

  /** How far the view is from its end, in px. */
  get fromEnd(): number { const { range, view } = this.sizes(); return range - view - this.position; }
  get top(): number { return this.position; }

  /** The user scrolls, by px: down, or up when it is negative. */
  scroll(by: number): void { this.scrollTo(this.parts().view, this.position + by); }

  /** What lies below the transcript is exchanged for something else. Without what is new in it, it is `first` px high. */
  exchangeComposer(height: number, first: number): void { this.composer = height; this.composerAtFirst = first; }

  /** What the composer does on every key: it makes itself one line high, reads how much its text needs, and takes that. */
  typeKey(): void {
    const height = this.composer;
    this.composer = SHORT;
    this.layOut(false);
    this.composer = height;
  }

  /** Paints: scroll events first, then animation frames, layout, and the observers of sizes. `each` is called for every picture. */
  async paint(frames = 1, each?: () => void): Promise<void> {
    for (let n = 0; n < frames; n += 1) {
      // Lets React, promises, and the short timers of the scrolling code run, as they do between two pictures.
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (this.host.childNodes.length === 0) continue;
      this.clock += 1000 / 60;
      if (this.scrolled) {
        this.scrolled = false;
        this.parts().view.hears("scroll");
      }
      for (const frame of this.frames.splice(0)) frame(this.clock);
      this.layOut(true);
      for (let round = 0; round < 4 && this.tellObservers(); round += 1) this.layOut(true);
      each?.();
    }
  }

  ask(element: PageElement): { height: number; range: number; position: number } {
    if (this.host.childNodes.length === 0) return { height: 0, range: 0, position: 0 };
    this.layOut(false);
    const { frame, view, content } = this.sizes();
    const parts = this.parts();
    if (element === parts.view) return { height: view, range: this.sizes().range, position: this.position };
    const height = element === parts.content ? content : element === parts.frame ? frame : 0;
    return { height, range: height, position: 0 };
  }

  scrollTo(element: PageElement, to: number): void {
    if (element !== this.parts().view) return;
    this.layOut(false);
    const { range, view } = this.sizes();
    const next = Math.max(0, Math.min(Math.round(to), range - view));
    if (next !== this.position) this.scrolled = true;
    this.position = next;
  }

  private searched = -1;
  private found!: { view: PageElement; frame: PageElement; content: PageElement; holder: PageElement; lines: PageNode[] };

  /** The elements that matter here, and the pieces of text in the transcript. */
  private parts() {
    if (this.searched === this.changes) return this.found;
    this.searched = this.changes;
    const elements = this.host.all().filter((node): node is PageElement => node instanceof PageElement);
    const view = elements.find((element) => element.className.includes("overflow-y-auto"));
    const content = elements.find((element) => element.className.includes("max-w-[800px]"));
    if (!view || !content) throw new Error("The transcript's view or its content is not on the page. Have the classes changed that they are found by?");
    const lines = content.all().filter((node) => node.nodeType === 3 && node.nodeValue !== "");
    return (this.found = { view, frame: view.parentNode as PageElement, content, holder: content.parentNode as PageElement, lines });
  }

  private sizes(lines = this.parts().lines.length, composer = this.composer) {
    const { view, holder } = this.parts();
    const frame = COLUMN - composer;
    const height = px(view.style["height"]) ?? frame;
    const content = lines * LINE;
    const held = holder === view ? content : Math.max(content, px(holder.style["minHeight"]) ?? 0);
    return { frame, view: height, content, range: Math.max(held, height) };
  }

  private layOut(paints: boolean): void {
    const { lines } = this.parts();
    const known = lines.filter((line) => this.laidOut.has(line)).length;
    if (this.engine === "WebKit" && (this.composerAtFirst !== null || known < lines.length)) {
      this.putBack(this.sizes(known, this.composerAtFirst ?? this.composer));
    }
    this.composerAtFirst = null;
    if (known < lines.length) this.laidOut = new Set(lines);
    if (paints || this.engine === "WebKit") this.putBack(this.sizes());
  }

  private putBack({ range, view }: { range: number; view: number }): void {
    if (this.position <= range - view) return;
    this.position = range - view;
    this.scrolled = true;
  }

  private tellObservers(): boolean {
    let told = false;
    for (const observer of [...this.observers]) {
      const entries = [...observer.told].flatMap(([target, was]) => {
        const { height } = this.ask(target);
        if (height === was) return [];
        observer.told.set(target, height);
        return [{ target, contentRect: { height } }];
      });
      if (entries.length === 0) continue;
      told = true;
      observer.callback(entries);
    }
    return told;
  }

  private stand(globals: Record<string, unknown>): void {
    for (const [name, value] of Object.entries(globals)) {
      this.before.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
  }
}
