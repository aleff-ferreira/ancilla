import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/*
 * The way back for the keyboard.
 *
 * A dialog that opens from a button of Radix's own gives the focus back to that button. Ancilla opens its dialogs by state:
 * from a shortcut, the palette, a menu. Radix knows no button then, and the focus is lost with the dialog. What is typed next
 * goes nowhere, or it answers an approval that waits, which "a", "r" and the digits do while nobody is writing.
 *
 * What had the focus as a dialog opened is often gone when it closes: a row of the palette, an item of a menu. So what had it
 * last outside of everything that lies over the page is kept here, for all dialogs together.
 */

/** What lies over the page for a while. A popover is a dialog to Radix. */
const LAYER = ':is([role="dialog"], [role="alertdialog"], [role="menu"])';
/** One that is on its way out, and takes along what is in it. */
const LEAVING = `${LAYER}[data-state="closed"]`;

export interface OpenDialog {
  readonly content: RefObject<HTMLElement>;
  /** What had the focus in the layer this dialog opened over, if it opened over one, as the palette can over any dialog. */
  under: HTMLElement | null;
  /** Whether it has yet to see to it that the focus is back: from when it opens until it has gone. */
  due: boolean;
}

/** The dialogs that are open, the topmost last. */
const dialogs: OpenDialog[] = [];
/** What had the focus last outside of all layers. */
let home: HTMLElement | null = null;
/** The field that was written in, as long as only the mouse has been used since: a press on a button takes the focus along. */
let field: HTMLElement | null = null;
/** What had the focus last in each layer. */
const inside = new WeakMap<Element, HTMLElement>();
/** When a dialog last heard Escape, and how long the key is still meant for it: many press it twice. */
let escaped = -Infinity;
const ESCAPE_AGAIN_MS = 400;

/** Whether one can write in it: it has a caret. */
const isField = (element: Element | null): element is HTMLInputElement => typeof (element as HTMLInputElement | null)?.selectionStart === "number";

/** Whether something other than the page itself has the focus, and not in here either. */
export function focusIsOutside(content: Element | null): boolean {
  const active = document.activeElement;
  return active !== null && active !== document.body && !content?.contains(active);
}

/** Puts the focus on the first of these that takes it. What is gone, hidden or disabled does not. */
function focusFirst(elements: ReadonlyArray<HTMLElement | null | undefined>): void {
  for (const element of elements) {
    element?.focus({ preventScroll: true });
    if (element && element === document.activeElement) return;
  }
}

/** The focus goes to this, or is about to. */
function onFocus(element: HTMLElement | null): void {
  if (!element) return;
  const layer = element.closest(LAYER);
  if (layer) {
    inside.set(layer, element);
    return;
  }
  const dialog = dialogs.at(-1);
  if (dialog) {
    // Radix holds the focus in an open dialog, but a field that had it before Radix looked, by `autoFocus`, is unknown to it.
    const content = dialog.content.current;
    if (content && inside.has(content)) focusFirst([inside.get(content), content]);
    // A field behind the dialog that asked for the focus gets it afterwards: the composer of a thread that has come up
    // meanwhile. Anything else, as the button of the menu that opened the dialog, is no place to go back to.
    if (!isField(element)) return;
  }
  home = element;
  if (isField(element)) field = null;
}

const onFocusIn = ({ target }: FocusEvent): void => onFocus(target as HTMLElement);
/** What an open dialog keeps the focus from never hears of it, so this looks at where the focus is going, too. */
const onFocusOut = ({ relatedTarget }: FocusEvent): void => onFocus(relatedTarget as HTMLElement | null);

function onPointerDown({ pointerType }: PointerEvent): void {
  const active = document.activeElement;
  // Back in a field, a phone would bring up its keyboard, although a button was touched.
  if (pointerType === "touch") field = null;
  else if (isField(active) && !active.closest(LAYER)) field = active;
}

function onKeyDown(event: KeyboardEvent): void {
  // Who goes on with the keys from what was pressed wants to come back to that.
  if (!(event.target as Element).closest?.(LAYER)) field = null;
  // The composer has the focus back already, and would stop the turn.
  if (event.key === "Escape" && event.timeStamp - escaped < ESCAPE_AGAIN_MS) event.stopPropagation();
}

let watchers = 0;

/** Keeps track of the focus for as long as there is a dialog on the page, open or not. */
export function watchFocus(): () => void {
  if (watchers++ === 0) {
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
  }
  return () => {
    if (--watchers > 0) return;
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
    home = field = null;
  };
}

/** Before the dialog takes the focus. */
export function dialogOpens(dialog: OpenDialog): void {
  const active = document.activeElement as HTMLElement | null;
  const layer = active?.closest(LAYER) ?? null;
  dialog.under = layer && !layer.matches(LEAVING) ? active : null;
  if (active && !layer && active !== document.body) home = active;
  dialog.due = true;
  dialogs.push(dialog);
}

export function dialogCloses(dialog: OpenDialog): void {
  const at = dialogs.indexOf(dialog);
  if (at >= 0) dialogs.splice(at, 1);
}

/**
 * Gives the focus back, unless a thread or a dialog that was opened from this one has it. While another dialog is open, it goes
 * nowhere else than there; one that is only just opening takes it itself.
 */
export function giveFocusBack(dialog: OpenDialog): void {
  if (!dialog.due || focusIsOutside(dialog.content.current)) return;
  const open = dialogs.at(-1);
  const places = [dialog.under, field, home].filter((place) => place && !place.closest(LEAVING) && (!open || open.content.current?.contains(place)));
  focusFirst([...places, open?.content.current]);
}

/** Radix puts the focus into a dialog that comes, but not into one that is called back while it fades. */
export function takeFocusAgain({ content: { current: content } }: OpenDialog): void {
  if (content && !content.contains(document.activeElement)) focusFirst([inside.get(content), content]);
}

/** What a dialog takes the key for is its own affair. A panel behind it would hear of it too, and close with it. */
export function dialogHearsEscape(event: KeyboardEvent): void {
  escaped = event.timeStamp;
  event.stopPropagation();
}

const useClientLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * For the content of every dialog: give it the ref, and spread over it what this returns. The focus goes back as soon as the
 * dialog closes, not when it has faded, or the first letters typed after Escape would be lost in it.
 */
export function useFocusReturn(isOpen: boolean, content: RefObject<HTMLElement>) {
  const [dialog] = useState<OpenDialog>(() => ({ content, under: null, due: false }));
  const was = useRef(isOpen);

  useClientLayoutEffect(() => {
    if (!isOpen) return;
    dialogOpens(dialog);
    return () => dialogCloses(dialog);
  }, [isOpen, dialog]);

  // By now the dialog has let go of the focus, and a thread that opened in the same step has taken it.
  useEffect(() => {
    if (was.current === isOpen) return;
    was.current = isOpen;
    if (isOpen) takeFocusAgain(dialog);
    else giveFocusBack(dialog);
  }, [isOpen, dialog]);

  // A dialog that is taken off the page while it is open does not see itself close.
  useEffect(() => () => giveFocusBack(dialog), [dialog]);

  useEffect(watchFocus, []);

  return {
    /** It has gone, and a press beside it may have taken the focus from where it was given: this is the last chance to look. */
    onCloseAutoFocus(event: Event) {
      event.preventDefault();
      // This comes a moment late, and the dialog may be open again.
      if (dialogs.includes(dialog)) return;
      giveFocusBack(dialog);
      dialog.due = false;
      dialog.under = null;
    },
    onEscapeKeyDown: dialogHearsEscape,
  };
}
