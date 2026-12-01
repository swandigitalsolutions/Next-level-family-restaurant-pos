/** The QR guest's retry key for one order (backend qrApi, migration 011). It
 * also seeds the guest session the server issues, so it comes from the CSPRNG. */
export function newOrderKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID().replace(/-/g, "");
  /* Plain http on the LAN has no randomUUID (secure contexts only), but
     getRandomValues works everywhere. The key seeds the guest session the
     server issues (qrApi), so it must not come from Math.random. */
  const bytes = c.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
