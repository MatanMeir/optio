import { createHash } from "node:crypto";

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "text/markdown": "md",
  "text/plain": "txt",
  "application/json": "json",
  "application/pdf": "pdf",
};

export interface Download {
  data: Buffer;
  contentType: string;
  /** The name the server gives the file (Content-Disposition), if any. */
  fileName?: string;
}

export interface DownloadLimits {
  /** Host the credential may go to; a redirect anywhere else fails the download. */
  host: string;
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
}

/** The file name a Content-Disposition header gives, `filename*` first. */
export function dispositionName(header: string | null): string | undefined {
  if (!header) return undefined;
  const encoded = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim());
    } catch {
      // fall through to the plain parameter
    }
  }
  return (
    /filename\s*=\s*"([^"]*)"/i.exec(header)?.[1] ?? /filename\s*=\s*([^;\s]+)/i.exec(header)?.[1]
  );
}

/**
 * A file name safe for a shell and a path: no directories, no leading dots,
 * only letters, digits, `.`, `_` and `-`, with an extension (the name's own,
 * else one for the content type, else `bin`).
 */
export function safeFileName(raw: string, contentType = ""): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext =
    (dot > 0 ? base.slice(dot + 1) : "")
      .replace(/[^A-Za-z0-9]/g, "")
      .slice(0, 10)
      .toLowerCase() ||
    EXTENSIONS[contentType] ||
    "bin";
  const cleanStem = stem
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
  return `${cleanStem || "attachment"}.${ext}`;
}

/** `name`, or `name-2`, `name-3`… when an earlier file took it (case-insensitively). */
export function uniqueFileName(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem}-${n}${ext}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
}

/**
 * Downloads `url` with `headers` (the provider's credential) under `limits`:
 * the size is enforced on the bytes as they stream, whatever Content-Length
 * says, and a redirect is followed only to `limits.host` over https, so the
 * credential never goes anywhere else.
 */
export async function downloadAttachment(
  url: string,
  headers: Record<string, string>,
  limits: DownloadLimits,
): Promise<Download> {
  const signal = AbortSignal.timeout(limits.timeoutMs);
  let target = new URL(url);
  try {
    for (let hop = 0; ; hop++) {
      if (target.protocol !== "https:" || target.hostname !== limits.host) {
        throw new Error(`redirected to ${target.host}, which Optio doesn't download from`);
      }
      const res = await fetch(target, { headers, redirect: "manual", signal });
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel().catch(() => {});
        if (hop >= limits.maxRedirects) throw new Error("too many redirects");
        target = new URL(location, target);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`the server answered HTTP ${res.status}`);
      }
      if (Number(res.headers.get("content-length")) > limits.maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`larger than ${limits.maxBytes} bytes`);
      }
      return {
        data: await readCapped(res, limits.maxBytes),
        contentType: (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase(),
        fileName: dispositionName(res.headers.get("content-disposition")),
      };
    }
  } catch (err) {
    if ((err as Error).name === "TimeoutError") {
      throw new Error(`timed out after ${Math.round(limits.timeoutMs / 1000)}s`);
    }
    throw err;
  }
}
