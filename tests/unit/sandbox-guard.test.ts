// The scripts that use real PayPal credentials must be unable to reach live PayPal.
import { describe, expect, it } from "vitest";
import { assertSandboxEnv, assertSandboxUrl, sandboxFetch, shortId } from "../../scripts/_sandbox";
import plan from "../../eval/sandbox-flows.json";

const keys = { PAYPAL_CLIENT_ID: "a", PAYPAL_CLIENT_SECRET: "b" };

describe("sandbox gate", () => {
  it("needs PAYPAL_ENV to say sandbox: live, unset and look-alikes are refused", () => {
    expect(() => assertSandboxEnv({ ...keys, PAYPAL_ENV: "sandbox" })).not.toThrow();
    for (const PAYPAL_ENV of ["live", "", undefined, "Sandbox", "sandbox "]) expect(() => assertSandboxEnv({ ...keys, PAYPAL_ENV })).toThrow(/PAYPAL_ENV/);
  });

  it("names the missing variables", () => {
    expect(() => assertSandboxEnv({ PAYPAL_ENV: "sandbox", PAYPAL_CLIENT_ID: "a" })).toThrow("PAYPAL_CLIENT_SECRET");
  });

  it("allows only the sandbox API host over https", () => {
    expect(() => assertSandboxUrl("https://api-m.sandbox.paypal.com/v1/oauth2/token")).not.toThrow();
    for (const u of ["https://api-m.paypal.com/v1/oauth2/token", "http://api-m.sandbox.paypal.com/", "https://api-m.sandbox.paypal.com.evil.test/", "https://api-m.sandbox.paypal.com:8443/", "https://x@api-m.sandbox.paypal.com/"]) {
      expect(() => assertSandboxUrl(u)).toThrow(/Refusing/);
    }
  });

  it("the guarded fetch never sends a refused request, and can lose an answer after the call was made", async () => {
    const sent: string[] = [];
    const f = sandboxFetch((async (u: URL) => {
      sent.push(String(u));
      return new Response('{"ok":true}', { status: 201 });
    }) as unknown as typeof fetch);
    await expect(f.fetch("https://api-m.paypal.com/v1/payments/payouts", { method: "POST" })).rejects.toThrow(/Refusing/);
    expect(sent).toHaveLength(0);
    f.state.dropAnswer = () => true;
    await expect(f.fetch("https://api-m.sandbox.paypal.com/v1/payments/payouts", { method: "POST" })).rejects.toThrow(/timeout/);
    expect(sent).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ status: 201, answerDropped: true, body: { ok: true } });
  });

  it("shortens PayPal ids", () => {
    expect(shortId("1AB23456CD789012E")).toBe("1AB2...12E");
    expect(shortId(null)).toBeNull();
  });

  it("the plan has unique ids, a rule for every flow and at least five double submissions", () => {
    expect(new Set(plan.flows.map((f) => f.id)).size).toBe(plan.flows.length);
    expect(plan.flows.every((f) => f.rule.length > 10)).toBe(true);
    expect(plan.flows.filter((f) => "double" in f && f.double).length).toBeGreaterThanOrEqual(5);
  });
});
