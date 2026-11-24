// Small client for the POS HTTP API, signing in as the local test accounts.
import { BASE, passwordFor } from "./config.mjs";

export { BASE };
const tokens = {};

export async function login(user, password = passwordFor(user)) {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: user, password }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

export async function tok(user) {
  if (!tokens[user]) {
    const r = await login(user);
    if (r.status !== 200) throw new Error(`login ${user} ${r.status}`);
    tokens[user] = r.body.token;
  }
  return tokens[user];
}

export function forget(user) {
  delete tokens[user];
}

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

export async function call(user, module, action, body = {}) {
  const r = await fetch(`${BASE}/api/callable/${module}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${await tok(user)}` },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: parse(await r.text()) };
}

export async function raw(path, opts = {}) {
  const r = await fetch(BASE + path, opts);
  return { status: r.status, body: parse(await r.text()), headers: r.headers };
}
