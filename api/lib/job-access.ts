import { timingSafeEqual } from "node:crypto";
import { apiKeys, sha256 } from "./rails";
import { getArtifactStore } from "./storage";

export type JobAccess = { ownerAccountId: string | null; accessTokenHash: string; locales: string[] };
type Manifest = JobAccess & { jobId: string; status: string };
const notFound = () => Response.json({ error: "not_found" }, { status: 404 });

export async function readJob(request: Request, id: string, locale?: string) {
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(id) || (locale !== undefined && !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(locale))) return notFound();
  const store = getArtifactStore();
  const manifest = await store.getJson<Manifest>(`jobs/${id}/manifest.json`);
  if (!manifest) return notFound();
  const { accessTokenHash, ownerAccountId, ...publicManifest } = manifest;
  const token = request.headers.get("X-Job-Token");
  const validToken = token && /^[a-f0-9]{64}$/.test(accessTokenHash) &&
    timingSafeEqual(Buffer.from(sha256(token), "hex"), Buffer.from(accessTokenHash, "hex"));
  if (!validToken) {
    const account = apiKeys.authenticate(request);
    if (account instanceof Response) return account;
    if (!account && !token) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (!account || account !== ownerAccountId) return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const headers = { "Cache-Control": "private, no-store" };
  if (locale === undefined) return Response.json(publicManifest, { headers });
  if (!manifest.locales?.includes(locale) || manifest.status !== "completed") return notFound();
  const catalog = await store.getJson(`jobs/${id}/${locale}.json`);
  return catalog ? Response.json(catalog, { headers }) : notFound();
}
