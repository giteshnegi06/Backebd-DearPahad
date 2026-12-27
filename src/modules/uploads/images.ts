import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import multer from "multer";
import sharp from "sharp";
import { env } from "../../config/env.js";
import { badRequest } from "../../lib/errors.js";

const root = path.resolve(env.UPLOAD_DIR);
/** Anyone can see product pictures. */
export const publicFolder = path.join(root, "public");
/** Photos of faulty products can show an address, so only staff can open them. */
export const privateFolder = path.join(root, "private");
for (const folder of [publicFolder, privateFolder]) mkdirSync(folder, { recursive: true });

export const receiveImages = (field: string, most: number) =>
  multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: most } }).array(field, most);

/**
 * Draws every picture anew as WebP. That proves it is a picture whatever its name says, and leaves out
 * hidden data such as the place where a photo was taken.
 */
export async function saveImage(data: Buffer, folder: string, size: number) {
  const name = `${randomUUID()}.webp`;
  try {
    const picture = sharp(data, { limitInputPixels: 50_000_000 });
    const { format } = await picture.metadata();
    if (!["jpeg", "png", "webp", "heif"].includes(format ?? "")) throw new Error("Not a photo");
    await picture
      .rotate()
      .resize(size, size, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 84 })
      .toFile(path.join(folder, name));
  } catch {
    throw badRequest("NOT_AN_IMAGE", "Please choose a JPG, PNG or WebP picture.");
  }
  return name;
}
