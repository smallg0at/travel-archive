import { extname } from "node:path";

const IMAGE_MIMES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".dng": "image/x-adobe-dng",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".cr2": "image/x-canon-cr2",
  ".cr3": "image/x-canon-cr3",
  ".nef": "image/x-nikon-nef",
  ".arw": "image/x-sony-arw",
  ".rw2": "image/x-panasonic-rw2",
  ".orf": "image/x-olympus-orf",
  ".raf": "image/x-fuji-raf",
};

const VIDEO_MIMES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".3gp": "video/3gpp",
  ".webm": "video/webm",
  ".mts": "video/mp2t",
  ".m2ts": "video/mp2t",
};

export type LocalMediaKind = "image" | "video";

export function localMediaKind(path: string): LocalMediaKind | null {
  const extension = extname(path).toLowerCase();
  if (IMAGE_MIMES[extension]) return "image";
  if (VIDEO_MIMES[extension]) return "video";
  return null;
}

export function localMediaMimeType(path: string): string {
  const extension = extname(path).toLowerCase();
  return IMAGE_MIMES[extension] ?? VIDEO_MIMES[extension] ?? "application/octet-stream";
}
