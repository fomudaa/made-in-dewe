import { existsSync, openSync, readFileSync, readSync, closeSync, statSync } from "node:fs";
import { join } from "node:path";

export const PART_SIZE = 20 * 1024 * 1024;
export const CLIENT_DATA_PATH = "/client/client.data";

export interface DataPackagePartEntry {
  file: string;
  size: number;
  sha256?: string;
}

export interface DataPackageManifest {
  size: number;
  sha256: string;
  partSize?: number;
  parts: Array<string | DataPackagePartEntry>;
}

export interface DataPackageSource {
  readonly mode: "single" | "parts" | "missing";
  readonly size: number;
  readonly partSize: number;
  readonly sha256: string;
  readonly etag: string;
  readonly directory: string;
  readonly parts: string[];
  readonly singleFile?: string;
}

/**
 * Resolves the 341 MiB ReGrowtopia 1.50 `client.data` package from either
 * `web/data/client/parts/` or `gt-localhost/data/client/parts/` (or a single `client.data`).
 */
export function resolveDataPackage(partsDirs: string[]): DataPackageSource {
  for (const partsDir of partsDirs) {
    const parentSingle = join(partsDir, "..", "client.data");
    if (existsSync(parentSingle)) {
      const st = statSync(parentSingle);
      if (st.isFile() && st.size > 0) {
        return {
          mode: "single",
          size: st.size,
          partSize: PART_SIZE,
          sha256: "",
          etag: `"${st.size}-${Math.floor(st.mtimeMs)}"`,
          directory: join(partsDir, ".."),
          parts: [],
          singleFile: parentSingle,
        };
      }
    }

    const manifestFile = join(partsDir, "manifest.json");
    if (!existsSync(manifestFile)) continue;
    try {
      const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as DataPackageManifest;
      if (!manifest || !Number.isFinite(manifest.size) || !Array.isArray(manifest.parts) || manifest.parts.length === 0) {
        continue;
      }
      const partFiles = manifest.parts
        .map((entry) => (typeof entry === "string" ? entry : entry?.file))
        .filter((name): name is string => typeof name === "string" && name.length > 0 && !name.includes(".."));
      if (partFiles.length !== manifest.parts.length) continue;
      const allExist = partFiles.every((name) => existsSync(join(partsDir, name)));
      if (!allExist) continue;
      return {
        mode: "parts",
        size: manifest.size,
        partSize: Number.isFinite(manifest.partSize) && (manifest.partSize ?? 0) > 0 ? manifest.partSize! : PART_SIZE,
        sha256: manifest.sha256,
        etag: `"${manifest.sha256}"`,
        directory: partsDir,
        parts: partFiles,
      };
    } catch {
      continue;
    }
  }

  return {
    mode: "missing",
    size: 0,
    partSize: PART_SIZE,
    sha256: "",
    etag: "",
    directory: "",
    parts: [],
  };
}

/** Reads an inclusive byte range `[start, end]` out of a resolved `DataPackageSource` as a Web ReadableStream. */
export function streamDataPackageRange(source: DataPackageSource, start: number, end: number): ReadableStream<Uint8Array> {
  const CHUNK_SIZE = 256 * 1024;
  if (source.mode === "single" && source.singleFile) {
    const filePath = source.singleFile;
    let pos = start;
    let fd: number | null = null;
    return new ReadableStream<Uint8Array>({
      start() {
        fd = openSync(filePath, "r");
      },
      pull(controller) {
        if (fd === null || pos > end) {
          if (fd !== null) {
            closeSync(fd);
            fd = null;
          }
          controller.close();
          return;
        }
        const toRead = Math.min(CHUNK_SIZE, end - pos + 1);
        const buf = new Uint8Array(toRead);
        const bytesRead = readSync(fd, buf, 0, toRead, pos);
        if (bytesRead <= 0) {
          closeSync(fd);
          fd = null;
          controller.close();
          return;
        }
        pos += bytesRead;
        controller.enqueue(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      },
      cancel() {
        if (fd !== null) {
          closeSync(fd);
          fd = null;
        }
      },
    });
  }

  // Split parts mode
  const partSize = source.partSize || PART_SIZE;
  let partIdx = Math.floor(start / partSize);
  let partPos = start - partIdx * partSize;
  let remaining = end - start + 1;
  let fd: number | null = null;

  const closeCurrent = () => {
    if (fd !== null) {
      closeSync(fd);
      fd = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      while (remaining > 0) {
        if (partIdx >= source.parts.length) {
          closeCurrent();
          controller.close();
          return;
        }
        if (fd === null) {
          const partName = source.parts[partIdx]!;
          fd = openSync(join(source.directory, partName), "r");
        }
        const partLeft = partSize - partPos;
        const toRead = Math.min(CHUNK_SIZE, remaining, partLeft);
        const buf = new Uint8Array(toRead);
        const bytesRead = readSync(fd, buf, 0, toRead, partPos);
        if (bytesRead <= 0) {
          closeCurrent();
          partIdx++;
          partPos = 0;
          continue;
        }
        partPos += bytesRead;
        remaining -= bytesRead;
        if (partPos >= partSize) {
          closeCurrent();
          partIdx++;
          partPos = 0;
        }
        controller.enqueue(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
        return;
      }
      closeCurrent();
      controller.close();
    },
    cancel() {
      closeCurrent();
    },
  });
}

/** Handles `GET` and `HEAD` requests for `/client/client.data` including HTTP `Range` (`206 Partial Content`). */
export function handleDataPackageRequest(req: Request, source: DataPackageSource): Response {
  if (source.mode === "missing") {
    return new Response(
      "Missing client.data package (neither web/data/client/parts nor gt-localhost/data/client/parts found).",
      { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } },
    );
  }

  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
    ETag: source.etag,
  };

  if (req.headers.get("if-none-match") === source.etag) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  const rangeHeader = req.headers.get("range");
  const isHead = req.method.toUpperCase() === "HEAD";

  if (!rangeHeader) {
    return new Response(isHead ? null : streamDataPackageRange(source, 0, source.size - 1), {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(source.size),
      },
    });
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (match[1] === "" && match[2] === "")) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${source.size}` },
    });
  }

  let start: number;
  let end: number;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${source.size}` },
      });
    }
    start = Math.max(0, source.size - suffix);
    end = source.size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? source.size - 1 : Math.min(source.size - 1, Number(match[2]));
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= source.size || end < start) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${source.size}` },
    });
  }

  const length = end - start + 1;
  return new Response(isHead ? null : streamDataPackageRange(source, start, end), {
    status: 206,
    headers: {
      ...baseHeaders,
      "Content-Range": `bytes ${start}-${end}/${source.size}`,
      "Content-Length": String(length),
    },
  });
}
