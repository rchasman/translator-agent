import { findRail, processWebhook } from "../../../../lib/rails";

export async function POST(request: Request, { params }: { params: Promise<{ rail: string }> }) {
  const adapter = findRail((await params).rail);
  if (adapter?.kind !== "async") return Response.json({ error: "not_found" }, { status: 404 });
  const event = await adapter.parseWebhook(new Uint8Array(await request.arrayBuffer()), request.headers);
  if (!event) return Response.json({ error: "invalid_signature" }, { status: 401 });
  return Response.json({ processed: await processWebhook(adapter, event) });
}
