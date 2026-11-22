import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AwaySummaryView, DesktopSwitchesView, KeepRunningDialog, type SwitchesProps } from "../src/components/assistant/DesktopPanel.js";
import { OrderCardView, type OrderCardProps } from "../src/components/assistant/OrderCard.js";
import { Modal } from "../src/components/ui/overlays.js";
import { Button, Toggle } from "../src/components/ui/primitives.js";
import { keepRunningControls, type DesktopRequest, type NetworkChoice } from "../src/model/desktop.js";
import { finding, noOrder, order, settings, standalone } from "./desktop-fixtures.js";

/**
 * What the Desktop tab says and offers. The card must say plainly that the person approves once and that the order then acts alone
 * (nothing is ever asked at the moment the connection drops), show what it will run and the fingerprint the approval is for, and
 * never offer an approval for an order that was changed after it was read. Every switch starts off.
 */

const CHOICES: NetworkChoice[] = [
  { name: "Example Home", connected: true },
  { name: "Example Phone", connected: false },
];

const card = (over: Partial<OrderCardProps> = {}): string =>
  renderToStaticMarkup(
    createElement(OrderCardView, {
      order: order(),
      settings: settings(),
      watching: false,
      choices: CHOICES,
      kept: ["Example Home"],
      fallback: "",
      edited: false,
      busy: null,
      error: null,
      onKeep: () => undefined,
      onAdd: () => undefined,
      onFallback: () => undefined,
      onSave: () => undefined,
      onApprove: () => undefined,
      onRevoke: () => undefined,
      onDryRun: () => undefined,
      ...over,
    }),
  );

const SWITCHES: SwitchesProps = {
  supported: true,
  settings: settings(),
  watching: false,
  collectorError: null,
  standalone: standalone(),
  busy: null,
  error: null,
  asking: false,
  onWatch: () => undefined,
  onAct: () => undefined,
  onStandalone: () => undefined,
  onConfirmKeep: () => undefined,
  onCancelKeep: () => undefined,
};

// The views that have no hooks are plain functions of their props: call them and walk the element tree they return, so that a
// press can be tried with no DOM.
const elementsOf = (node: ReactNode): ReactElement[] => {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  if (!isValidElement(node)) return [];
  const element = node as ReactElement;
  return [element, ...elementsOf((element.props as { children?: ReactNode }).children)];
};
const textOf = (node: ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return isValidElement(node) ? textOf(((node as ReactElement).props as { children?: ReactNode }).children) : "";
};
const propsOf = (element: ReactElement | undefined): Record<string, unknown> => {
  assert.ok(element, "the element is in the tree");
  return element.props as Record<string, unknown>;
};
const KEEP_LABEL = "Keep running when the window is closed";
const keepSwitch = (tree: ReactNode): ReactElement | undefined => elementsOf(tree).find((element) => element.type === Toggle && propsOf(element)["label"] === KEEP_LABEL);
const buttonNamed = (tree: ReactNode, name: string): ReactElement | undefined => elementsOf(tree).find((element) => element.type === Button && textOf(propsOf(element)["children"] as ReactNode) === name);

const switchesOf = (html: string): Array<{ label: string; checked: boolean; disabled: boolean }> =>
  [...html.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map((match) => ({
    label: /aria-label="([^"]*)"/.exec(match[0])?.[1] ?? "",
    checked: /aria-checked="true"/.test(match[0]),
    disabled: /disabled=""/.test(match[0]),
  }));

const buttons = (html: string): string[] => [...html.matchAll(/<button(?![^>]*role="switch")[^>]*>([\s\S]*?)<\/button>/g)].map((match) => match[1]?.replace(/<[^>]+>/g, "").trim() ?? "");

describe("the order card", () => {
  it("says that the person approves once, and that the order then acts alone and never asks anything when the connection drops", () => {
    const html = card();
    assert.match(html, /You approve this once, here\./);
    assert.match(html, /it reconnects it by itself, whether you are at the PC or away, and it never asks you anything at that moment/);
    assert.match(html, /Nothing it does needs your password, administrator rights or a click\./);
  });

  it("starts empty with a way to read the order: no approval is offered for an order that does not exist", () => {
    const html = card({ order: noOrder(), kept: ["Example Home"] });
    assert.match(html, /Not set up/);
    assert.deepEqual(buttons(html), ["Add", "Read the order"], "adding a network by name, and reading the order: no approval");
    assert.doesNotMatch(html, /Fingerprint/);
    assert.doesNotMatch(html, /What it will run/);
    assert.match(html, /placeholder="No backup network configured"/, "an empty backup says so");
    assert.match(html, /Leave it empty for none\./);
  });

  it("will not read an order with no network picked", () => {
    const html = card({ order: noOrder(), kept: [] });
    assert.match(html, /Pick at least one network\./);
    assert.match(html, /<button[^>]*disabled=""[^>]*>[\s\S]*?Read the order/);
  });

  it("shows the order exactly as saved: its words, the two commands it runs, its limits and the fingerprint the approval is for", () => {
    const html = card();
    assert.match(html, /Waiting for your approval/);
    assert.match(html, /Keeps &quot;Example Home&quot; connected, by itself, with no question asked\./);
    assert.match(html, /netsh wlan connect name=&quot;Example Home&quot;/);
    assert.match(html, /netsh wlan disconnect/);
    assert.match(html, /What it will run, and nothing else/);
    assert.match(html, /A stuck attempt[\s\S]*Cancelled and made again after 20 s\./);
    assert.match(html, /Fingerprint 0123456789ab\. Approving covers exactly this and nothing else; if anything above changes, you approve again\./);
    assert.deepEqual(buttons(html), ["Add", "Approve, once"]);
  });

  it("lists the backup network in the commands it would run", () => {
    const html = card({ order: order({ manifest: { ...order().manifest!, fallback: "Example Phone" } }), fallback: "Example Phone" });
    assert.match(html, /netsh wlan connect name=&quot;Example Phone&quot;/);
  });

  it("offers to take the approval back once approved, and then no approval", () => {
    const html = card({ order: order({ approved: true, approvedAt: 1_700_000_000_000 }) });
    assert.match(html, /Approved/);
    assert.deepEqual(buttons(html), ["Add", "Take the approval back"]);
    assert.doesNotMatch(html, /Approve, once/);
  });

  it("offers no approval, and shows no stale order, while the networks are changed and not yet saved", () => {
    const html = card({ edited: true, kept: ["Example Home", "Example Phone"], order: order({ approved: true }) });
    assert.match(html, /You changed the networks\. Save to read the order as it will be, then approve that\./);
    assert.doesNotMatch(html, /Approve, once/);
    assert.doesNotMatch(html, /Take the approval back/);
    assert.doesNotMatch(html, /Fingerprint/);
    assert.deepEqual(buttons(html), ["Add", "Save and read the order"]);
  });

  it("lists the networks as a plain list with the connected one marked and the picked ones checked", () => {
    const html = card({ kept: ["Example Home"] });
    assert.match(html, /Example Home<\/span><span[^>]*>connected now<\/span>/);
    // (The switch below the list renders a hidden checkbox of its own: only the visible ones are the networks.)
    const boxes = [...html.matchAll(/<input type="checkbox"(?![^>]*aria-hidden)[^>]*>/g)].map((match) => /checked=""/.test(match[0]));
    assert.deepEqual(boxes, [true, false]);
    assert.match(card({ choices: [], kept: [] }), /No Wi-Fi network is known yet\. Connect to one, or type its name below\./);
  });

  it("says what is missing before the order acts, and that it acts by itself when nothing is", () => {
    assert.match(card(), /It is not acting yet\. To start it: approve the order, then switch Watch on, then switch Act on\./);
    const armed = card({ order: order({ approved: true, keeper: { armed: true, dryRun: false, episode: null, recoveries: 0, internetDownSince: null } }), settings: settings({ watch: true, act: true }), watching: true });
    assert.match(armed, /Acting by itself/);
    assert.match(armed, /It is on and acting by itself\./);
    assert.doesNotMatch(armed, /It is not acting yet/);
  });

  it("has the rehearsal switch, off by default, saying it only makes the order do less", () => {
    const html = card();
    assert.deepEqual(switchesOf(html), [{ label: "Rehearse only: do not run the commands", checked: false, disabled: false }]);
    assert.match(html, /Off by default; it can only make the order do less\./);
    assert.equal(switchesOf(card({ settings: settings({ dryRun: true }) }))[0]?.checked, true);
  });

  it("disables everything while a call is out, and shows an error in words", () => {
    const html = card({ busy: "approve", error: "The order changed after it was shown: read it again before approving." });
    assert.match(html, /role="alert"[^>]*>The order changed after it was shown/);
    assert.equal(switchesOf(html)[0]?.disabled, true);
    assert.match(html, /<fieldset[^>]*disabled=""/);
  });
});

describe("the switches", () => {
  it("are all off until the person switches them on", () => {
    const html = renderToStaticMarkup(createElement(DesktopSwitchesView, SWITCHES));
    assert.deepEqual(switchesOf(html), [
      { label: "Watch the Wi-Fi", checked: false, disabled: false },
      { label: "Let the approved order act", checked: false, disabled: false },
      { label: "Keep running when the window is closed", checked: false, disabled: false },
    ]);
    assert.match(html, /Off until you switch it on\./);
    assert.match(html, /Right after a restart, before you sign in, nothing of Ancilla runs: Windows&#x27; own auto-connect is what works then\./);
  });

  it("show what is on, and the standalone state in words", () => {
    const html = renderToStaticMarkup(createElement(DesktopSwitchesView, { ...SWITCHES, settings: settings({ watch: true, act: true }), standalone: standalone({ registered: true, via: "task", owner: "standalone" }) }));
    assert.deepEqual(switchesOf(html).map((s) => s.checked), [true, true, true]);
    assert.match(html, /It is running in the background now\./);
  });

  it("show progress while the background start is set up, which can take up to 20 seconds, and lock the others meanwhile", () => {
    const html = renderToStaticMarkup(createElement(DesktopSwitchesView, { ...SWITCHES, busy: "standalone" }));
    assert.match(html, /Starting it in the background can take up to 20 seconds\./);
    assert.deepEqual(switchesOf(html).map((s) => s.disabled), [true, true, true]);
  });

  it("show the reason a refusal gives, in the words the server used", () => {
    const html = renderToStaticMarkup(createElement(DesktopSwitchesView, { ...SWITCHES, error: "The Sentinel is running in another Ancilla process (process 41). Close that one, or use Ancilla there." }));
    assert.match(html, /role="alert"[^>]*>The Sentinel is running in another Ancilla process \(process 41\)\. Close that one, or use Ancilla there\./);
  });

  it("cannot be switched on where the background start is not offered, and say why", () => {
    const html = renderToStaticMarkup(createElement(DesktopSwitchesView, { ...SWITCHES, standalone: standalone({ available: false, reason: "The Sentinel can be kept running in the background from the installed Ancilla app on Windows only." }) }));
    assert.deepEqual(switchesOf(html).map((s) => s.disabled), [false, false, true]);
    assert.match(html, /from the installed Ancilla app on Windows only\./);
  });

  it("stay off on a computer that is not Windows, and say so", () => {
    const html = renderToStaticMarkup(createElement(DesktopSwitchesView, { ...SWITCHES, supported: false }));
    assert.deepEqual(switchesOf(html).map((s) => s.disabled), [true, true, true]);
    assert.match(html, /Desktop mode watches Windows PCs\./);
  });

  it("say when the reader of the Windows log stopped", () => {
    const html = renderToStaticMarkup(createElement(DesktopSwitchesView, { ...SWITCHES, settings: settings({ watch: true }), collectorError: "PowerShell exited with code 1" }));
    assert.match(html, /The reader of the Windows log stopped: PowerShell exited with code 1/);
  });
});

describe("turning on keep running: ask first", () => {
  // What the hook does with the controls: `state.asking` is the dialog, `state.sent` the calls that would reach the server.
  const harness = () => {
    const state = { asking: false, sent: [] as DesktopRequest[] };
    const controls = () => keepRunningControls(state.asking, (asking) => void (state.asking = asking), (request) => void state.sent.push(request));
    return { state, controls };
  };
  const ON: DesktopRequest = { method: "POST", path: "/desktop/standalone", body: { enable: true } };
  const OFF: DesktopRequest = { method: "POST", path: "/desktop/standalone", body: { enable: false } };

  it("flipping the switch on only opens the dialog: nothing is sent", () => {
    const { state, controls } = harness();
    controls().onSwitch(true);
    assert.equal(state.asking, true);
    assert.deepEqual(state.sent, []);
    controls().onSwitch(true);
    assert.deepEqual(state.sent, [], "flipping it again changes nothing");
  });

  it("confirming sends enable: true, once, and closes the dialog", () => {
    const { state, controls } = harness();
    controls().onSwitch(true);
    controls().onConfirm();
    assert.deepEqual(state.sent, [ON]);
    assert.equal(state.asking, false);
    controls().onConfirm();
    assert.deepEqual(state.sent, [ON], "a second click while the dialog closes sends nothing");
  });

  it("a confirm with no dialog open sends nothing", () => {
    const { state, controls } = harness();
    controls().onConfirm();
    assert.deepEqual(state.sent, []);
  });

  it("cancelling sends nothing, closes the dialog, and the switch stays off", () => {
    const { state, controls } = harness();
    controls().onSwitch(true);
    const open = renderToStaticMarkup(createElement(DesktopSwitchesView, { ...SWITCHES, asking: state.asking }));
    assert.equal(switchesOf(open)[2]?.checked, false, "the switch shows what is set up, not what was asked: it is still off while the dialog is open");
    controls().onCancel();
    assert.equal(state.asking, false);
    assert.deepEqual(state.sent, []);
    assert.equal(switchesOf(renderToStaticMarkup(createElement(DesktopSwitchesView, { ...SWITCHES, asking: state.asking })))[2]?.checked, false);
    controls().onConfirm();
    assert.deepEqual(state.sent, [], "and the dialog's button no longer does anything");
  });

  it("flipping the switch off acts at once, with no dialog", () => {
    const { state, controls } = harness();
    controls().onSwitch(false);
    assert.deepEqual(state.sent, [OFF]);
    assert.equal(state.asking, false);
  });
});

describe("the confirmation dialog", () => {
  const dialog = (over: { open?: boolean; onConfirm?: () => void; onCancel?: () => void } = {}) => KeepRunningDialog({ open: true, onConfirm: () => undefined, onCancel: () => undefined, ...over });

  it("says in plain words what will be created, and how it goes away", () => {
    const tree = dialog();
    assert.equal(tree.type, Modal);
    assert.equal(propsOf(tree)["title"], "Keep the Sentinel running when the window is closed?");
    assert.equal(propsOf(tree)["description"], "This changes your Windows sign-in, so it asks first.");
    const body = textOf(propsOf(tree)["children"] as ReactNode);
    assert.match(body, /It creates a scheduled task named "Ancilla Sentinel", for your own Windows account only\./);
    assert.match(body, /starts the Sentinel when you sign in, with your own rights and no administrator prompt, and Windows starts it again if it stops\./);
    assert.match(body, /If Windows does not allow the task, it adds a start entry to your own Run list instead\./);
    assert.match(body, /nothing restarts it there if it stops\./);
    assert.match(body, /Turning the switch off removes the task or the entry, and so does uninstalling Ancilla\./);
    assert.match(body, /Starting it can take up to 20 seconds\./);
  });

  it("is open when asked to be, and closed otherwise", () => {
    assert.equal(propsOf(dialog({ open: true }))["open"], true);
    assert.equal(propsOf(dialog({ open: false }))["open"], false);
  });

  it("has a cancel button and a confirm button, each wired to its own handler", () => {
    const seen: string[] = [];
    const tree = dialog({ onConfirm: () => void seen.push("confirm"), onCancel: () => void seen.push("cancel") });
    (propsOf(buttonNamed(tree, "Cancel"))["onClick"] as () => void)();
    assert.deepEqual(seen, ["cancel"]);
    (propsOf(buttonNamed(tree, "Set it up and keep it running"))["onClick"] as () => void)();
    assert.deepEqual(seen, ["cancel", "confirm"]);
    assert.equal(elementsOf(propsOf(tree)["children"] as ReactNode).filter((element) => element.type === Button).length, 2);
  });

  it("counts Escape and a click outside the dialog as no", () => {
    const seen: string[] = [];
    const close = propsOf(dialog({ onConfirm: () => void seen.push("confirm"), onCancel: () => void seen.push("cancel") }))["onOpenChange"] as (open: boolean) => void;
    close(false);
    assert.deepEqual(seen, ["cancel"]);
    close(true);
    assert.deepEqual(seen, ["cancel"], "being opened is not an answer");
  });
});

describe("both places that have the switch", () => {
  it("show the same dialog: the view that the tab and Settings both render holds it, wired to the same handlers as the switch", () => {
    const seen: string[] = [];
    const view = DesktopSwitchesView({ ...SWITCHES, asking: true, onStandalone: (on) => void seen.push(`flip ${on}`), onConfirmKeep: () => void seen.push("confirm"), onCancelKeep: () => void seen.push("cancel") });
    const dialogs = elementsOf(view).filter((element) => element.type === KeepRunningDialog);
    assert.equal(dialogs.length, 1);
    assert.equal(propsOf(dialogs[0])["open"], true);
    (propsOf(dialogs[0])["onConfirm"] as () => void)();
    (propsOf(dialogs[0])["onCancel"] as () => void)();
    (propsOf(keepSwitch(view))["onChange"] as (on: boolean) => void)(true);
    assert.deepEqual(seen, ["confirm", "cancel", "flip true"]);
    assert.equal(propsOf(elementsOf(DesktopSwitchesView(SWITCHES)).find((element) => element.type === KeepRunningDialog))["open"], false, "closed until the switch asks");
  });

  it("are both built from the one view and the one hook", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "components");
    const panel = readFileSync(join(root, "assistant", "DesktopPanel.js"), "utf8");
    assert.equal(panel.match(/DesktopSwitchesView,\s*\{\s*\.\.\.switches\s*\}/g)?.length, 2, "the tab and the Settings wrapper render the same view");
    assert.equal(panel.match(/KeepRunningDialog,\s*\{/g)?.length, 1, "and the dialog is made in that one view only");
    assert.match(readFileSync(join(root, "settings", "DesktopSection.js"), "utf8"), /DesktopSwitches,/, "Settings has no switches of its own");
  });
});

describe("what happened while the person was away", () => {
  it("shows the summary, when they came back, and a way to say it was read", () => {
    const away = finding({ kind: "away-summary", severity: "warn", title: "While you were away (47 min)", detail: "The Wi-Fi dropped twice. Ancilla reconnected it twice.", resolvedAt: 1, updatedAt: 1_000_000 });
    const html = renderToStaticMarkup(createElement(AwaySummaryView, { finding: away, now: 1_000_000 + 2 * 60_000, onDismiss: () => undefined }));
    assert.match(html, /While you were away/);
    assert.match(html, /While you were away \(47 min\)/);
    assert.match(html, /The Wi-Fi dropped twice\. Ancilla reconnected it twice\./);
    assert.match(html, /something happened/);
    assert.match(html, /Back 2 minutes ago\./);
    assert.deepEqual(buttons(html), ["Got it"]);
    assert.match(renderToStaticMarkup(createElement(AwaySummaryView, { finding: { ...away, severity: "minor" }, now: 0, onDismiss: () => undefined })), /quiet/);
  });
});

describe("what looking at Settings starts", () => {
  it("is nothing: the Settings section reads only the saved settings, and the whole status is read only by the Desktop tab", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "components");
    assert.match(readFileSync(join(root, "settings", "DesktopSection.js"), "utf8"), /DesktopSwitches,\s*\{\s*light:\s*true/);
    const panel = readFileSync(join(root, "assistant", "DesktopPanel.js"), "utf8");
    assert.match(panel, /useDesktopSwitches\(props\.bump,\s*props\.changed,\s*props\.light === true\)/);
    assert.match(panel, /useDesktopSwitches\(props\.bump,\s*props\.changed\);/, "the tab asks for the status");
  });
});

describe("what registers something on this PC", () => {
  // The standalone call writes a start at sign-in. Only the switch's own handler may build it: found by reading the compiled screens.
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? sources(path) : name.endsWith(".js") ? [path] : [];
    });

  it("is built in one place, and reached from one place: the keep-running controls, wired to the switch and to the dialog", () => {
    const callers = sources(root).filter((path) => /desktopRequests\.standalone\(/.test(readFileSync(path, "utf8")));
    assert.deepEqual(callers.map((path) => path.slice(root.length + 1).replace(/\\/g, "/")), ["model/desktop.js"]);
    // Twice there: off from the switch and on from the confirm button (the tests above pin which is which).
    assert.equal(readFileSync(join(root, "model", "desktop.js"), "utf8").match(/desktopRequests\.standalone\(/g)?.length, 2);
    const panel = readFileSync(join(root, "components", "assistant", "DesktopPanel.js"), "utf8");
    assert.equal(panel.match(/keepRunningControls\(/g)?.length, 1);
    assert.match(panel, /keepRunningControls\(asking,\s*setAsking,\s*\(request\)\s*=>\s*void run\("standalone",\s*\(\)\s*=>\s*send\(call,\s*request\)\)\)/);
    assert.match(panel, /onStandalone:\s*keep\.onSwitch/);
    assert.match(panel, /onConfirmKeep:\s*keep\.onConfirm/);
    assert.match(panel, /onCancelKeep:\s*keep\.onCancel/);
    // Nothing reads the path as a literal elsewhere to call it by hand.
    const literal = sources(root).filter((path) => /"\/desktop\/standalone"/.test(readFileSync(path, "utf8")));
    assert.deepEqual(literal.map((path) => path.slice(root.length + 1).replace(/\\/g, "/")).sort(), ["components/assistant/DesktopPanel.js", "model/desktop.js"]);
  });
});
