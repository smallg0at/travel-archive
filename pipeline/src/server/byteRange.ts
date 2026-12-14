export interface ByteRange {
  start: number;
  end: number;
  length: number;
}

export type ByteRangeResult = { kind: "none" } | { kind: "range"; range: ByteRange } | { kind: "invalid" };

/** Parses one RFC 7233 byte range. Multiple and malformed ranges are refused. */
export function parseByteRange(header: string | undefined, size: number): ByteRangeResult {
  if (header === undefined || header === "") return { kind: "none" };
  if (!Number.isSafeInteger(size) || size <= 0) return { kind: "invalid" };

  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return { kind: "invalid" };

  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) {
      return { kind: "invalid" };
    }
    end = Math.min(end, size - 1);
  }

  return { kind: "range", range: { start, end, length: end - start + 1 } };
}
