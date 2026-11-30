import "./_env";
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { trustProxySetting } from "../src/server/security";

/**
 * On AWS a request reaches the server through CloudFront and then the load
 * balancer; each appends to X-Forwarded-For. TRUST_PROXY=<VPC CIDR> with
 * TRUST_PROXY_HOPS=2 must pick the viewer address CloudFront wrote, ignore
 * anything a client wrote further left, and believe nothing at all when the
 * direct peer is not the load balancer — otherwise the login lockout and rate
 * limits could be dodged by inventing an address.
 */

test("without TRUST_PROXY_HOPS nothing changes", () => {
  assert.equal(trustProxySetting("", undefined), "loopback");
  assert.equal(trustProxySetting("true", undefined), "loopback");
  assert.equal(trustProxySetting("false", undefined), false);
  assert.equal(trustProxySetting("10.0.0.0/16", undefined), "10.0.0.0/16");
  assert.equal(trustProxySetting("10.0.0.0/16", ""), "10.0.0.0/16");
});

test("a bad TRUST_PROXY_HOPS or a keyword peer list is a startup error, not a silent default", () => {
  assert.throws(() => trustProxySetting("10.0.0.0/16", "1"), /TRUST_PROXY_HOPS/);
  assert.throws(() => trustProxySetting("10.0.0.0/16", "x"), /TRUST_PROXY_HOPS/);
  assert.throws(() => trustProxySetting("loopback", "2"), /addresses or CIDRs/);
});

async function ipSeen(remoteAddress: string, xff: string): Promise<string> {
  const trust = trustProxySetting("10.0.0.0/16", "2") as boolean | string; // a function; Fastify's typings omit it here
  const app = Fastify({ trustProxy: trust });
  app.get("/ip", async (req) => ({ ip: req.ip }));
  try {
    const res = await app.inject({ url: "/ip", remoteAddress, headers: { "x-forwarded-for": xff } });
    return res.json().ip;
  } finally {
    await app.close();
  }
}

test("behind CloudFront and the load balancer the viewer address is used", async () => {
  assert.equal(await ipSeen("10.0.1.5", "203.0.113.7, 130.176.1.1"), "203.0.113.7");
  assert.equal(await ipSeen("::ffff:10.0.1.5", "203.0.113.7, 130.176.1.1"), "203.0.113.7");
});

test("an address the client prepended is ignored", async () => {
  assert.equal(await ipSeen("10.0.1.5", "6.6.6.6, 203.0.113.7, 130.176.1.1"), "203.0.113.7");
});

test("a peer outside the VPC is believed about nothing", async () => {
  assert.equal(await ipSeen("198.51.100.9", "6.6.6.6, 130.176.1.1"), "198.51.100.9");
});
