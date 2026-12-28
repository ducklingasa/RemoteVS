// Shared by the extension and the PWA: what may be attached from the phone.

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENTS = 5;

// VS Code turns these into image attachments for vision models; other types are attached as plain files.
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);
const TEXT_EXT = new Set([
  "txt", "md", "json", "jsonc", "log", "csv", "tsv", "xml", "yaml", "yml", "toml", "ini", "env", "diff", "patch",
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "java", "cs", "go", "rs", "rb", "php", "c", "h", "cpp", "hpp",
  "sh", "ps1", "bat", "sql", "html", "css", "scss", "vue", "svelte", "kt", "swift",
]);

export type AttachmentKind = "image" | "text";

export function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function kindOf(name: string): AttachmentKind | null {
  const ext = extensionOf(name);
  if (IMAGE_EXT.has(ext)) return "image";
  if (TEXT_EXT.has(ext)) return "text";
  return null;
}

/** Keeps the file readable for Copilot while making it safe to use as a path segment. */
export function sanitizeName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "").replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "").trim();
  const clipped = base.length > 80 ? base.slice(-80) : base;
  return clipped || "file";
}

export type UploadCheck = { ok: true } | { ok: false; status: 413 | 415; error: string };

export function checkUpload(name: string, size: number): UploadCheck {
  const kind = kindOf(name);
  if (!kind) return { ok: false, status: 415, error: "This file type cannot be attached." };
  const max = kind === "image" ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES;
  if (size > max) return { ok: false, status: 413, error: `File is too large (limit ${Math.round(max / 1024 / 1024)} MB).` };
  return { ok: true };
}

/** `accept` value for the phone's file picker. */
export const ACCEPT = ["image/*", ...[...TEXT_EXT].map((e) => `.${e}`)].join(",");

export function isAttachmentId(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-f]{32}$/.test(v);
}
