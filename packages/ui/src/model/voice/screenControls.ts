import type { NamedControl } from "./protocol.js";

const pressable = 'button, a[href], summary, input:is([type=button],[type=submit],[type=reset],[type=checkbox],[type=radio]), [role=button], [role=tab], [role=menuitem], [role=option], [role=checkbox], [role=radio], [role=switch], [role=combobox]';
const editable = 'textarea, select, input:not([type=hidden],[type=file],[type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=image]), [contenteditable=true][role=textbox]';
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

function labels(el: HTMLElement): string[] {
  const labelledBy = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).map(id => document.getElementById(id)?.textContent ?? "").join(" ");
  const nativeField = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
  const names = [el.getAttribute("aria-label"), labelledBy, el.getAttribute("title"), el.getAttribute("placeholder")];
  if (nativeField) {
    names.push(...Array.from(el.labels ?? [], label => label.innerText));
    if (el instanceof HTMLInputElement && ["button", "submit", "reset"].includes(el.type)) names.push(el.value);
  } else if (!el.isContentEditable) names.push(el.innerText);
  return names.filter((s): s is string => !!s?.trim()).map(normalize);
}

function available(el: HTMLElement): boolean {
  if (!el.getClientRects().length || getComputedStyle(el).visibility !== "visible") return false;
  if (el.matches(":disabled") || el.closest('[inert], [hidden], [aria-hidden=true], [aria-disabled=true]')) return false;
  return !(el instanceof HTMLAnchorElement) || el.origin === location.origin;
}

/** Operates one available control on Ancilla's current screen using its own event handlers. */
export function operateNamedControl(control: NamedControl): boolean {
  if (!control || (control.kind !== "press_control" && control.kind !== "set_field") || typeof control.label !== "string") return false;
  const label = normalize(control.label);
  if (!label) return false;
  const dialog = Array.from(document.querySelectorAll<HTMLElement>('dialog[open], [role=dialog][aria-modal=true], [role=alertdialog]')).filter(available).at(-1);
  const surface = dialog ?? document;
  const matches = Array.from(surface.querySelectorAll<HTMLElement>(control.kind === "press_control" ? pressable : editable))
    .filter(el => available(el) && labels(el).includes(label));
  if (matches.length !== 1) return false;
  const el = matches[0]!;
  if (control.kind === "press_control") {
    el.click();
    return true;
  }
  if (typeof control.value !== "string") return false;
  if (el.getAttribute("aria-readonly") === "true") return false;
  if (el instanceof HTMLSelectElement) {
    const option = Array.from(el.options).filter(o => !o.matches(":disabled") && (o.value === control.value || normalize(o.label) === normalize(control.value)));
    if (option.length !== 1) return false;
    el.value = option[0]!.value;
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (el.readOnly) return false;
    // Use the browser's setter so controlled fields observe the same input event as typing.
    const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setValue = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
    const previous = el.value;
    setValue.call(el, control.value);
    if (el.value !== control.value) {
      setValue.call(el, previous);
      return false;
    }
  } else if (el.isContentEditable) {
    el.textContent = control.value;
  } else return false;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}
