import { useEffect, useLayoutEffect, useRef } from "react";

/** A modal's keyboard contract (#61: shared by Sheet and the sound manager):
 * focus moves in on open and back to the trigger on close, Tab stays inside,
 * Escape closes. Put the returned ref on the element with role="dialog"
 * and tabIndex={-1}. */
export function useDialog(open: boolean, onClose: () => void) {
  const dialogRef = useRef<HTMLDivElement>(null);
  /* #67: onClose is new every render. Kept in a ref so the listener is not
     re-attached by a render that happens DURING a key press (the first press
     unlocks audio and re-renders); the browser skips a listener removed
     mid-dispatch, which swallowed the first Escape. */
  const close = useRef(onClose);
  useLayoutEffect(() => { close.current = onClose; });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return close.current();
      /* aria-modal says the page behind is inert, so Tab has to stay in here;
         without this a keyboard user tabbed straight out of an open Settle
         sheet into the menu grid behind the backdrop. */
      if (e.key !== "Tab" || !dialogRef.current) return;
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
      )].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const inside = dialogRef.current.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  /* Move focus into the dialog when it opens and give it back when it closes.
     Keyed on `open` alone: onClose is a fresh function most renders, and
     re-running this would yank focus out of a field mid-typing. */
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    if (!dialogRef.current?.contains(document.activeElement)) dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (previous && document.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [open]);
  return dialogRef;
}
