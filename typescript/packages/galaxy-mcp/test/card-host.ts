/**
 * A stand-in MCP Apps host for card tests: runs a card page's script against the few DOM pieces
 * it uses, and lets a test deliver host messages and click the card's buttons.
 */
import { runInNewContext } from "node:vm";

export const toolResult = (data: unknown, pagination: Record<string, unknown> | null = null) => ({
  content: [{ type: "text", text: JSON.stringify({ success: true, data, pagination }) }],
});

/** The few DOM pieces the page uses. Text is kept as plain strings among the children. */
export class Node {
  children: (Node | string)[] = [];
  attributes: Record<string, string> = {};
  listeners: Record<string, () => unknown> = {};
  className = "";
  type = "";
  disabled = false;
  constructor(readonly tag: string) {}
  append(...nodes: (Node | string)[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: (Node | string)[]) {
    this.children = nodes;
  }
  addEventListener(type: string, listener: () => unknown) {
    this.listeners[type] = listener;
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  get text(): string {
    return this.children.map((child) => (typeof child === "string" ? child : child.text)).join("");
  }
  all(match: (node: Node) => boolean): Node[] {
    const found: Node[] = [];
    for (const child of this.children) {
      if (typeof child === "string") continue;
      if (match(child)) found.push(child);
      found.push(...child.all(match));
    }
    return found;
  }
}

/** Timers for the card's own clock; a test that moves time itself passes its own. */
export interface CardTimers {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

/** A clock that moves only when told to, for a card that does something every so often. */
export function manualClock() {
  let now = 0;
  let next = 0;
  const due = new Map<number, { at: number; callback: () => void }>();
  return {
    setTimeout: (callback: () => void, ms: number) => (due.set(++next, { at: now + ms, callback }), next),
    clearTimeout: (handle: unknown) => void due.delete(handle as number),
    /** Move the clock on, running whatever fell due, then let the card settle. */
    advance: async (ms: number) => {
      now += ms;
      for (const [handle, timer] of [...due].sort(([, a], [, b]) => a.at - b.at)) {
        if (timer.at > now) continue;
        due.delete(handle);
        timer.callback();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

const realTimers: CardTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function runCard(html: string, timers: CardTimers = realTimers) {
  const root = new Node("main");
  const sent: Record<string, any>[] = [];
  const parent = { postMessage: (message: Record<string, any>) => sent.push(message) };
  const listeners: ((event: { source: unknown; data: unknown }) => void)[] = [];
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  // Whether the frame's page is showing, and whether the frame is scrolled into view: a card
  // that checks again on a timer asks both.
  const page = { visibilityState: "visible", listeners: [] as (() => void)[] };
  const inView: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
  runInNewContext(script, {
    window: { parent, addEventListener: (type: string, f: (typeof listeners)[number]) => type === "message" && listeners.push(f) },
    document: {
      getElementById: () => root,
      createElement: (tag: string) => new Node(tag),
      createElementNS: (_namespace: string, tag: string) => new Node(tag),
      documentElement: { style: {}, getBoundingClientRect: () => ({ height: 200 }) },
      get visibilityState() {
        return page.visibilityState;
      },
      addEventListener: (type: string, f: () => void) => type === "visibilitychange" && page.listeners.push(f),
    },
    IntersectionObserver: class {
      constructor(private readonly report: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() {
        inView.push(this.report);
      }
    },
    ResizeObserver: class {
      constructor(private readonly report: () => void) {}
      observe() {
        this.report();
      }
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const card = {
    root,
    sent,
    deliver: async (data: Record<string, unknown>) => {
      for (const listener of listeners) listener({ source: parent, data: { jsonrpc: "2.0", ...data } });
      await settle();
    },
    initialize: (hostContext: Record<string, unknown> = {}) =>
      card.deliver({ id: sent[0]!.id, result: { hostCapabilities: { serverTools: {} }, hostContext } }),
    open: async (args: Record<string, unknown>, data: unknown, pagination: Record<string, unknown> | null) => {
      await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: args } });
      await card.deliver({ method: "ui/notifications/tool-result", params: toolResult(data, pagination) });
    },
    button: (label: string) => root.all((n) => n.tag === "button" && n.text === label)[0],
    click: async (label: string) => {
      const button = card.button(label);
      if (!button) throw new Error(`no "${label}" button in: ${root.text}`);
      await button.listeners.click!();
      await settle();
    },
    // A row's name, without the number before it or the line under it.
    rows: () => root.all((n) => n.tag === "li").map((li) => li.all((n) => n.className === "name")[0]!.children.find((child) => typeof child === "string")),
    numbers: () => root.all((n) => n.className === "hid").map((n) => n.text),
    title: () => root.all((n) => n.className === "title")[0]!.text,
    // What the card says it is showing and how much of it: the line under its header.
    scope: () => root.all((n) => n.className === "status")[0]?.text ?? "",
    origin: () => root.all((n) => n.className === "origin")[0]?.text,
    /** The line a card shows from its result above the rows. */
    notice: () => root.all((n) => n.tag === "p" && n.className === "message")[0]?.text,
    error: () => root.all((n) => n.tag === "p" && n.className === "error")[0]?.text,
    /** Hide the frame's page or show it again, as when the user switches to another tab or app. */
    setVisible: async (visible: boolean) => {
      page.visibilityState = visible ? "visible" : "hidden";
      for (const listener of page.listeners) listener();
      await settle();
    },
    /** Scroll the frame out of view or back; its page stays visible all the while. */
    setInView: async (isIntersecting: boolean) => {
      for (const report of inView) report([{ isIntersecting }]);
      await settle();
    },
    /** The tool calls the card has asked the host to make. */
    calls: () => sent.filter((message) => message.method === "tools/call").map((message) => message.params),
  };
  return card;
}
