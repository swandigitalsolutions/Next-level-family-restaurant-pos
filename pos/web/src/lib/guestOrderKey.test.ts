/**
 * Security audit 30 Nov 2026 (SEC-L1): the QR guest's order key seeds the
 * guest session the server issues, so it must come from the CSPRNG. Served
 * over plain http on the restaurant LAN, `crypto.randomUUID` does not exist
 * (it needs a secure context) and the key fell back to Math.random.
 */
import { describe, test, expect, vi, afterEach } from "vitest";
import { newOrderKey } from "./guestOrderKey";

afterEach(() => vi.restoreAllMocks());

describe("QR guest order key", () => {
  test("without randomUUID (plain-http LAN), it still never uses Math.random", () => {
    const real = globalThis.crypto;
    const insecure = { getRandomValues: real.getRandomValues.bind(real) } as Crypto;
    vi.stubGlobal("crypto", insecure);
    const mathRandom = vi.spyOn(Math, "random");
    try {
      const keys = new Set(Array.from({ length: 50 }, () => newOrderKey()));
      expect(mathRandom).not.toHaveBeenCalled();
      expect(keys.size).toBe(50);
      for (const k of keys) expect(k).toMatch(/^[A-Za-z0-9_-]{32,128}$/); // accepted by the server (qrApi QR_CLIENT_REF_RE)
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("with randomUUID it keeps the existing 32-hex-character form", () => {
    expect(newOrderKey()).toMatch(/^[0-9a-f]{32}$/);
  });
});
