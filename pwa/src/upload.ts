import { checkUpload, kindOf } from "../../src/server/uploadRules";
import { jpegName, scaledSize } from "./attach-core";

const MAX_SIDE = 2048;

/** Phone photos are large and often HEIC; re-encode images as a JPEG no larger than 2048 px. */
export async function prepareFile(file: File): Promise<File> {
  const isImage = kindOf(file.name) === "image" || file.type.startsWith("image/");
  if (!isImage) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const { width, height } = scaledSize(bitmap.width, bitmap.height, MAX_SIDE);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    return blob ? new File([blob], jpegName(file.name), { type: "image/jpeg" }) : file;
  } catch {
    return file;
  }
}

export interface UploadedFile {
  id: string;
  name: string;
  size: number;
}

export async function uploadFile(file: File, token: string): Promise<UploadedFile> {
  const verdict = checkUpload(file.name, file.size);
  if (!verdict.ok) throw new Error(verdict.error);
  const res = await fetch(`/upload?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: file,
  });
  const data = (await res.json().catch(() => ({}))) as Partial<UploadedFile> & { error?: string };
  if (!res.ok || !data.id) throw new Error(data.error ?? `Upload failed (${res.status})`);
  return { id: data.id, name: data.name ?? file.name, size: data.size ?? file.size };
}
