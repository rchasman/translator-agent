import { BlobPreconditionFailedError, get, list, put } from "@vercel/blob";

// A process-local mutex cannot protect balances across serverless instances.
export async function updateBlob<T, R>(path: string, change: (value: T | null) => { value: T; result: R }) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await get(path, { access: "private", useCache: false });
    const { value, result } = change(current?.stream ? JSON.parse(await new Response(current.stream).text()) : null);
    try {
      await put(path, JSON.stringify(value), {
        access: "private", addRandomSuffix: false, contentType: "application/json",
        allowOverwrite: !!current, ifMatch: current?.blob.etag,
      });
      return result;
    } catch (error) {
      if (!(error instanceof BlobPreconditionFailedError)) {
        if (current) throw error;
        // A competing first write can fail with an already-exists error instead of 412.
        const winner = await get(path, { access: "private", useCache: false });
        if (!winner) throw error;
        await winner.stream?.cancel();
      }
      if (attempt < 7) await new Promise(resolve => setTimeout(resolve, Math.random() * 20 * 2 ** attempt));
    }
  }
  throw new Error("Concurrent ledger update. Retry the request.");
}

export interface ArtifactStore {
  readonly backend: "vercel-blob" | "memory";
  putJson<T>(path: string, data: T): Promise<{ path: string; url: string }>;
  getJson<T>(path: string): Promise<T | null>;
  listPaths(prefix: string): Promise<string[]>;
}

export class VercelBlobStore implements ArtifactStore {
  readonly backend = "vercel-blob";

  async putJson<T>(path: string, data: T) {
    const { pathname, url } = await put(path, JSON.stringify(data), {
      access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json",
    });
    return { path: pathname, url };
  }

  async getJson<T>(path: string): Promise<T | null> {
    const blob = await get(path, { access: "private", useCache: false });
    return blob?.statusCode === 200 ? JSON.parse(await new Response(blob.stream).text()) : null;
  }

  async listPaths(prefix: string) {
    const paths: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix, cursor });
      paths.push(...page.blobs.map(blob => blob.pathname));
      cursor = page.cursor;
    } while (cursor);
    return paths;
  }
}

declare global {
  var translatorArtifacts: Map<string, string> | undefined;
}
const artifacts = globalThis.translatorArtifacts ??= new Map<string, string>();
export function resetMemoryStore(prefix = "") {
  for (const path of artifacts.keys()) if (path.startsWith(prefix)) artifacts.delete(path);
}

export class MemoryBlobStore implements ArtifactStore {
  readonly backend = "memory";

  async putJson<T>(path: string, data: T) {
    artifacts.set(path, JSON.stringify(data));
    return { path, url: `memory://${path}` };
  }

  async getJson<T>(path: string): Promise<T | null> {
    const data = artifacts.get(path);
    return data === undefined ? null : JSON.parse(data);
  }

  async listPaths(prefix: string) {
    return [...artifacts.keys()].filter(path => path.startsWith(prefix)).sort();
  }
}

export function getArtifactStore(): ArtifactStore {
  if (process.env.BLOB_READ_WRITE_TOKEN?.trim()) return new VercelBlobStore();
  if (process.env.VERCEL_ENV === "production") throw new Error("BLOB_READ_WRITE_TOKEN is required in production");
  return new MemoryBlobStore();
}
