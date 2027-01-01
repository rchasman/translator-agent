import { z } from "zod";
import { hashRequest, negotiatePayment } from "../../../../lib/rails";

const schema = z.object({
  rail: z.string(),
  amountMicros: z.union([z.string().regex(/^[1-9]\d{0,17}$/), z.number().int().positive()]).transform(String),
});

export async function POST(request: Request) {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid_request" }, { status: 400 });
  const { rail, amountMicros } = parsed.data;
  const result = await negotiatePayment(request, {
    purpose: "fund", rail, requestHash: hashRequest(parsed.data), amountMicros: BigInt(amountMicros),
  });
  if (result instanceof Response) return result;
  throw new Error("Funding cannot reserve a balance");
}
