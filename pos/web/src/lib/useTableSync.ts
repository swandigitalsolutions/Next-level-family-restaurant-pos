/**
 * Keep a list live: refetch when the server says it changed (a content-free
 * "tables.changed" or "menu.changed" signal), after a reconnect, when the
 * screen comes back into view, and every 15 s while visible in case a frame
 * was lost. Signals are debounced (#21): a burst is one refetch.
 */
import { useEffect, useRef } from "react";
import { useRealtime } from "./session";
import { RESYNC_EVENT } from "./realtime";

const DEBOUNCE_MS = 500;
const TABLE_EVENTS = ["tables.changed", "qr_order.status", RESYNC_EVENT];
const MENU_EVENTS = ["menu.changed", RESYNC_EVENT];

function useLiveList(reload: () => void, events: string[], pollMs: number): void {
  const latest = useRef(reload);
  latest.current = reload;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useRealtime(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => latest.current(), DEBOUNCE_MS);
  }, events);
  useEffect(() => {
    const ifVisible = () => { if (document.visibilityState === "visible") latest.current(); };
    const id = setInterval(ifVisible, pollMs);
    document.addEventListener("visibilitychange", ifVisible);
    window.addEventListener("focus", ifVisible);
    return () => {
      clearInterval(id);
      clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", ifVisible);
      window.removeEventListener("focus", ifVisible);
    };
  }, [pollMs]);
}

export const useTableSync = (reload: () => void, pollMs = 15_000) =>
  useLiveList(reload, TABLE_EVENTS, pollMs);

/** #41: tills, the waiter tablet and the guest menu refetch the catalog when it changes. */
export const useMenuSync = (reload: () => void, pollMs = 60_000) =>
  useLiveList(reload, MENU_EVENTS, pollMs);
