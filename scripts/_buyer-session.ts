// One sandbox buyer, logged in once, approving many sandbox orders in PayPal's own checkout page.
import { mkdirSync } from "node:fs";
import { chromium, type Browser, type BrowserContext } from "@playwright/test";
import { assertSandboxUrl, SANDBOX_CHECKOUT_HOST } from "./_sandbox";

export class BuyerSession {
  private browser?: Browser;
  private context?: BrowserContext;
  private used = 0;
  constructor(
    private readonly returnBase: string,
    private readonly email: string,
    private readonly password: string,
  ) {}

  async approve(approveUrl: string): Promise<void> {
    assertSandboxUrl(approveUrl, SANDBOX_CHECKOUT_HOST);
    if (this.used++ % 8 === 0) await this.close(); // a fresh browser now and then keeps memory down
    this.browser ??= await chromium.launch();
    if (!this.context) {
      this.context = await this.browser.newContext();
      await this.context.route(`${this.returnBase}/**`, (r) => r.fulfill({ body: "back in SettleAI" }));
    }
    const page = await this.context.newPage();
    try {
      const pay = page.locator('#payment-submit-btn, [data-testid="submit-button-initial"]').first();
      const email = page.locator("#email");
      const password = page.locator("#password");
      const returned = page.waitForURL((u) => u.href.startsWith(this.returnBase), { timeout: 170_000 });
      returned.catch(() => {});
      await page.goto(approveUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await email.or(password).or(pay).first().waitFor({ state: "visible", timeout: 60_000 });
      if (!(await pay.isVisible())) {
        if (await email.isVisible()) {
          await email.fill(this.email);
          const next = page.locator("#btnNext");
          if (await next.isVisible()) await next.click();
        }
        await password.waitFor({ state: "visible", timeout: 60_000 });
        await password.fill(this.password);
        await page.locator("#btnLogin").click();
        await pay.waitFor({ state: "visible", timeout: 90_000 });
      }
      await pay.click({ timeout: 60_000 });
      await returned;
    } catch (err) {
      mkdirSync(".data", { recursive: true });
      await page.screenshot({ path: ".data/checkout-failure.png" }).catch(() => {});
      const at = page.url().startsWith("http") ? new URL(page.url()).pathname : "blank page";
      await this.close();
      throw new Error(`Sandbox checkout did not complete at ${at}: ${(err as Error).message.split("\n")[0]}`);
    } finally {
      await page.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => {});
    this.browser = undefined;
    this.context = undefined;
  }
}
