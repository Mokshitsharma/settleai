import { getContainer } from "@/core/container";
import { handle, requireUser } from "../../../_lib";

/** Admin finishes a settlement that was decided but interrupted. The recorded split is used; nothing is paid twice. */
export const POST = handle(async (_req: Request, ctx: RouteContext<"/api/disputes/[id]/finish">) => {
  const user = await requireUser(["admin"]);
  const { id } = await ctx.params;
  const c = await getContainer();
  await c.disputes.finishSettlement({ disputeId: id, adminId: user.id });
  await c.deliverMockWebhooks();
  return Response.json({ ok: true });
});
