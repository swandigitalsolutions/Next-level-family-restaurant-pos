/**
 * Thin client for the in-restaurant server.
 *
 * Every staff action is a POST to /api/callable/{module}/{action} with a
 * bearer token — the same shape the handlers have always spoken, so this file
 * stays small and there is one place that knows about transport.
 *
 * The session token lives in localStorage because POS tablets are shared
 * devices that get locked and unlocked all shift; a sessionStorage token would
 * log the cashier out every time the tab was reloaded. The token carries no
 * role and no permissions — the server re-reads those from Postgres on every
 * request — so a stolen token cannot be edited into a more powerful one.
 */
import { clearAllDrafts } from "./waiterCart";

const TOKEN_KEY = "nlfr.session.token";

/** Fired on `window` when the server refuses this device's session token. */
export const AUTH_LOST_EVENT = "nlfr:auth-lost";

export interface SessionUser {
  id: string;
  username: string;
  full_name: string;
  role: "admin" | "manager" | "owner" | "billing" | "kitchen" | "cafe_billing";
  /** The live feeds the server gives this role (wsHub CHANNELS_BY_ROLE, #79). */
  channels?: string[];
  /** The feeds that may ring (wsHub alarmsForRole, #75/B9); the bell follows these. */
  alarms?: string[];
  has_bar?: boolean; // M6
}

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }

  /** True when the right response is "send them back to the login screen". */
  get isAuthFailure(): boolean {
    return this.status === 401 || (this.status === 403 && this.code === "permission-denied");
  }
}

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable — the session lasts until reload */
  }
}

async function parse(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function request(path: string, init: RequestInit): Promise<any> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    // A failed fetch here almost always means the tablet lost the restaurant's
    // wifi, not that the server is broken. Say so, because the two have very
    // different fixes and staff will be reading this mid-service.
    throw new ApiError(0, "offline", "Cannot reach the POS server. Check this device's wifi.");
  }

  const body = await parse(res);
  /* A 401 on a signed-in call means this session is over — signed out on
     another device, password changed, or the shift-long token expired. Drop
     the token and tell the session, which sends the user to the login screen.
     Without this the till stayed "signed in" with every tap failing on a
     line of red text. (A failed sign-in is also a 401, but it carried no
     token, so it is not a lost session.) */
  if (res.status === 401 && new Headers(init.headers).has("authorization")) {
    setToken(null);
    try {
      window.dispatchEvent(new Event(AUTH_LOST_EVENT));
    } catch {
      /* no window (tests) */
    }
  }
  if (!res.ok) {
    const code = body?.error?.code ?? "internal";
    const message = body?.error?.message ?? `Request failed (${res.status})`;
    throw new ApiError(res.status, code, message);
  }
  return body;
}

/**
 * Download the sales CSV (admin and manager). The export endpoint is a GET
 * that needs the session header, so a plain link cannot carry it: fetch it,
 * then hand the browser the file. Throws ApiError with the server's message
 * (e.g. "That range covers more than … bills").
 */
export async function downloadReport(params: { type: string; from?: string; to?: string }): Promise<string> {
  const token = getToken();
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]);
  let res: Response;
  try {
    res = await fetch(`/api/reports/export?${qs}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  } catch {
    throw new ApiError(0, "offline", "Cannot reach the POS server. Check this device's wifi.");
  }
  if (!res.ok) {
    const body = await parse(res);
    if (res.status === 401) {
      setToken(null);
      window.dispatchEvent(new Event(AUTH_LOST_EVENT));
    }
    const message = typeof body?.error === "string" ? body.error : body?.error?.message ?? `Export failed (${res.status})`;
    throw new ApiError(res.status, "export-failed", message);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "sales-report.csv";
  saveFile(await res.blob(), name);
  return name;
}

/** Hand the browser a file to save. */
export function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Call a staff action. Throws ApiError on anything but 2xx. */
export async function callable<T = any>(module: string, action: string, body: unknown = {}): Promise<T> {
  const token = getToken();
  return request(`/api/callable/${module}/${action}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
}

export async function login(username: string, password: string): Promise<{ token: string; user: SessionUser }> {
  const out = await request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  setToken(out.token);
  return { token: out.token, user: out.user };
}

/**
 * Who am I, right now? Worth calling on app start and after a reconnect: it is
 * the cheapest way to notice that an owner changed this person's role or
 * deactivated them while the tab was open.
 */
export async function me(): Promise<SessionUser> {
  const out = await request("/api/auth/me", {
    headers: { ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}) },
  });
  return out.user;
}

/**
 * Sign out on the server as well as in this browser.
 *
 * The local token is cleared FIRST and unconditionally, so pressing "Sign out"
 * always signs you out of this device even with the server unreachable — a
 * cashier handing over a tablet must never be left logged in because the wifi
 * dropped. The server call then ends the session everywhere else; it is
 * deliberately not awaited by the caller and never throws.
 */
export function logout(): void {
  const token = getToken();
  setToken(null);
  // A shared waiter tablet keeps no cart, note or retry key for the next person.
  clearAllDrafts();
  if (!token) return;
  void fetch("/api/auth/logout", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    // Survives the navigation that usually follows a sign-out.
    keepalive: true,
  }).catch(() => {
    /* Offline, or the server is down. The device is signed out regardless;
       the token expires on its own within the shift. */
  });
}
