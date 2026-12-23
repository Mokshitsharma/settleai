// pnpm refund:resolve <refundId> --paypal-refund <id> | --not-made
// Closes a refund that `pnpm reconcile` reports as refund_unconfirmed, after a person looked it up in PayPal.
// --paypal-refund books it as completed; --not-made closes it so the action can be repeated with a fresh id.
import "./_env";
import { loadConfig } from "@/core/config";
import { createContainer } from "@/core/container";

async function main() {
  const [refundId, flag, paypalRefundId] = process.argv.slice(2);
  if (!refundId || !((flag === "--paypal-refund" && paypalRefundId) || flag === "--not-made")) throw new Error("Usage: pnpm refund:resolve <refundId> --paypal-refund <id> | --not-made");
  const c = await createContainer(loadConfig());
  await c.treasury.resolveUnconfirmedRefund({ refundId, paypalRefundId, actor: "admin:cli" });
  console.log(`${refundId}: ${paypalRefundId ? "booked as completed" : "closed as not made"}. Now repeat the action in the app to finish it.`);
  await c.dbHandle.close();
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
