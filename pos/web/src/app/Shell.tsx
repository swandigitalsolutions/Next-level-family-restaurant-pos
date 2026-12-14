/**
 * The app shell: top bar, role-driven navigation, the alarm bar, and the
 * offline notice.
 *
 * Navigation is a bottom tab bar on a phone (thumb reach) and a left sidebar
 * from 1024px. The tabs come from the role matrix in lib/nav, so a cook's
 * device simply has no Staff tab to find.
 *
 * The kitchen screen opts out of all of this — it is wall-mounted, dark, and
 * read from across a room, so it renders full-bleed with its own chrome.
 */
import { useEffect, useState } from "react";
import { callable } from "../lib/api";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useSession } from "../lib/session";
import { alarmChannels } from "../lib/realtime";
import { navFor, tabsFor } from "../lib/nav";
import { Button, Sheet } from "../components/ui";
import { dropDrafts, hasDraft } from "../lib/draftCart";
import { Icon } from "../components/Icon";
import { ThemeToggle } from "../components/ThemeToggle";
import { SoundManager, AlarmBar } from "../alarm/SoundManager";
import { useAlarm, useAudioUnlockOnFirstGesture } from "../alarm/useAlarm";
import "./Shell.css";

/** #76: the owner's unread Owner's account bills — asked on each navigation and
 *  every minute. Their list marks them seen, so it shows none while open. */
function useOwnerUnread(on: boolean, path: string): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    let live = true;
    const ask = () => void callable<{ unread: number }>("reports", "ownerAccountUnread").then((r) => live && setN(r.unread)).catch(() => {});
    ask();
    const t = setInterval(ask, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [on, path]);
  return on && path !== "/owner-account" ? n : 0;
}

const CONNECTION_LABEL = {
  connected: "Live",
  connecting: "Reconnecting",
  offline: "Offline",
} as const;

export function Shell() {
  const { user, role, connection, signOut } = useSession();
  const alarm = useAlarm();
  const [soundOpen, setSoundOpen] = useState(false);
  const sounds = alarmChannels(user?.alarms ?? user?.channels); // #79, B9: none = no bell, no Order sounds
  const [menuOpen, setMenuOpen] = useState(false);
  const [keepAsk, setKeepAsk] = useState(false); // A6-b
  const [moreOpen, setMoreOpen] = useState(false);
  const location = useLocation();
  const unread = useOwnerUnread(role === "owner", location.pathname);
  useAudioUnlockOnFirstGesture();

  if (!role || !user) return null;
  // V20: a phone shows the first name only (CSS hides the rest).
  const [first, rest] = (user.full_name || user.username).split(/(?<=^\S+)\s+/);

  const items = navFor(role, user?.has_bar !== false);
  const current = items.find((i) => location.pathname.startsWith(i.path));
  const tabs = tabsFor(items, location.pathname);
  const badge = (path: string) => path === "/owner-account" && unread > 0 && (
    <em className="shell-badge num"><span className="sr-only">, </span>{unread}<span className="sr-only"> unread</span></em>
  );
  // One section (the waiter): no tab bar to cover the bottom of the screen (#8).
  const single = items.length <= 1;

  return (
    <div className={single ? "shell is-single" : "shell"}>
      <AlarmBar />

      <header className="shell-top">
        <div className="shell-brand">
          {/* The logo is a white-ground badge, so it sits on its own light chip
              rather than directly on the bar — otherwise it shows as a white
              square in dark mode. */}
          <img className="shell-logo" src="/brand/logo-badge.png" alt="" width={40} height={40} />
          <span className="shell-brand-text">
            <strong>Next Level</strong>
            <span>{current?.label ?? "POS"}</span>
          </span>
        </div>

        <span className={`shell-conn shell-conn-${connection}`} title={CONNECTION_LABEL[connection]}>
          <i aria-hidden="true" />
          <span className="shell-conn-text">{CONNECTION_LABEL[connection]}</span>
        </span>

        <ThemeToggle />

        {sounds.length > 0 && (
          <button
            type="button"
            className={alarm.settings.muted ? "shell-icon is-muted" : "shell-icon"}
            onClick={() => setSoundOpen(true)}
            aria-label="Order sounds"
          >
            <Icon name={alarm.settings.muted ? "bell-off" : "bell"} />
          </button>
        )}

        <button
          type="button"
          className="shell-user"
          onClick={() => setMenuOpen((v) => !v)}
          aria-expanded={menuOpen}
        >
          <span className="shell-user-name">
            <span className="shell-user-first">{first}</span> {rest && <span className="shell-user-rest">{rest}</span>}
          </span>
          <span className="shell-user-role">{role.replace("_", " ")}</span>
        </button>

        {menuOpen && (
          <div className="shell-menu" role="menu">
            {sounds.length > 0 && (
              <button type="button" onClick={() => { setMenuOpen(false); setSoundOpen(true); }}>
                Order sounds
              </button>
            )}
            {/* A till sits on a busy counter and this button is one row below
                "Order sounds". Tapped by accident mid-service it drops the
                cashier to the login screen and loses whatever is in the
                basket, so it asks first. */}
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                if (hasDraft(user.id)) return setKeepAsk(true);
                if (confirm("Sign out?")) signOut();
              }}
            >
              Sign out
            </button>
          </div>
        )}
      </header>

      {connection === "offline" && (
        <p className="shell-offline" role="status">
          No connection to the POS server. Billing needs it — check this device&rsquo;s wifi.
        </p>
      )}

      {alarm.settings.muted && sounds.length > 0 && (
        <p className="shell-muted" role="status">
          Order sounds are muted on this device. New orders arrive silently.
        </p>
      )}

      <div className="shell-body">
        <nav className="shell-side" aria-label="Sections">
          {items.map((item) => (
            <NavLink key={item.path} to={item.path} className={({ isActive }) => (isActive ? "is-active" : "")}>
              <Icon name={item.icon} />
              {item.label}
              {badge(item.path)}
            </NavLink>
          ))}
        </nav>

        {/* Keyed on the path so React remounts on navigation and the arrival
            animation replays for each screen. */}
        <main className="shell-main m-route" key={location.pathname}>
          <Outlet />
        </main>
      </div>

      {!single && <nav className="shell-tabs" aria-label="Sections">
        {tabs.primary.map((item) => (
          <NavLink key={item.path} to={item.path} className={({ isActive }) => (isActive ? "is-active" : "")}>
            <Icon name={item.icon} size={22} />
            {item.short}
            {badge(item.path)}
          </NavLink>
        ))}
        {/* T-09: on a phone the bar holds five tabs; the rest are one tap away. */}
        {tabs.more.length > 0 && (
          <button
            type="button"
            className={tabs.moreActive ? "is-active" : ""}
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            aria-current={tabs.moreActive ? "page" : undefined}
            onClick={() => setMoreOpen(true)}
          >
            <Icon name="more" size={22} />
            More
          </button>
        )}
      </nav>}
      <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title="More sections">
        <nav className="shell-more" aria-label="More sections">
          {tabs.more.map((item) => (
            <NavLink
              key={item.path}
              to={item.path}
              className={({ isActive }) => (isActive ? "is-active" : "")}
              onClick={() => setMoreOpen(false)}
            >
              <Icon name={item.icon} />
              {item.label}
              {badge(item.path)}
            </NavLink>
          ))}
        </nav>
      </Sheet>

      {/* A6-b: a bill still on a till is the cashier's call, not lost silently. */}
      <Sheet
        open={keepAsk}
        onClose={() => setKeepAsk(false)}
        title="Sign out with an unsaved bill?"
        footer={
          <>
            <Button onClick={() => { dropDrafts(user.id); signOut(); }}>Discard it</Button>
            <Button variant="primary" onClick={() => signOut()}>Keep it for me</Button>
          </>
        }
      >
        <p>A bill on this device is not settled yet. Keep it and it comes back when you sign in again today, or discard it.</p>
      </Sheet>

      <SoundManager open={soundOpen} onClose={() => setSoundOpen(false)} channels={sounds} />
    </div>
  );
}
