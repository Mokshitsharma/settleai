// Safety gate for scripts that call the real PayPal sandbox. Nothing may leave this process for any PayPal host other
// than api-m.sandbox.paypal.com, and PAYPAL_ENV must say "sandbox" in so many words (an unset value is refused too).
export const SANDBOX_API_HOST = "api-m.sandbox.paypal.com";
export const SANDBOX_CHECKOUT_HOST = "www.sandbox.paypal.com";

export class NotSandboxError extends Error {}

export function assertSandboxEnv(env: Record<string, string | undefined>): void {
  if (env.PAYPAL_ENV !== "sandbox") throw new NotSandboxError(`PAYPAL_ENV must be exactly "sandbox" (it is ${env.PAYPAL_ENV ? "something else" : "not set"})`);
  const missing = ["PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET"].filter((k) => !env[k]);
  if (missing.length) throw new NotSandboxError(`Add to .env.local: ${missing.join(", ")}`);
}

export function assertSandboxUrl(url: string, host = SANDBOX_API_HOST): URL {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.hostname !== host || u.port !== "" || u.username !== "") throw new NotSandboxError(`Refusing to call ${u.protocol}//${u.host}: only https://${host} is allowed`);
  return u;
}

export interface PayPalCall {
  method: string;
  path: string;
  requestId?: string;
  status: number;
  /** PayPal answered, but the app was told the call timed out. */
  answerDropped: boolean;
  body: unknown;
}

/**
 * fetch that refuses every non-sandbox URL, records each call, and can lose PayPal's answer after PayPal has acted
 * (set `dropAnswer`), which is what a timeout on a slow network looks like to the app.
 */
export function sandboxFetch(real: typeof fetch = fetch) {
  const calls: PayPalCall[] = [];
  const state: { dropAnswer?: (method: string, path: string) => boolean } = {};
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = assertSandboxUrl(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    const res = await real(u, { ...init, redirect: "error" });
    if (u.pathname === "/v1/oauth2/token") return res;
    const text = await res.text();
    const drop = state.dropAnswer?.(method, u.pathname) ?? false;
    calls.push({ method, path: u.pathname, requestId: new Headers(init?.headers).get("paypal-request-id") ?? undefined, status: res.status, answerDropped: drop, body: text ? JSON.parse(text) : null });
    if (drop) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    return new Response(text || null, { status: res.status, headers: res.headers });
  }) as typeof fetch;
  return { fetch: impl, calls, state };
}

/** Enough of a PayPal id to find it in the dashboard, not enough to use it. */
export function shortId(id: string | null | undefined): string | null {
  return id ? `${id.slice(0, 4)}...${id.slice(-3)}` : null;
}
