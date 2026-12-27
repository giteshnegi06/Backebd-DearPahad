import { randomUUID } from "node:crypto";
import multer from "multer";
import sharp from "sharp";
import { db } from "../../db/pool.js";
import { badRequest } from "../../lib/errors.js";

/**
 * public: anyone can see product pictures.
 * private: photos of faulty products can show an address, so only staff can open them.
 */
type Visibility = "public" | "private";

export const receiveImages = (field: string, most: number) =>
  multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: most } }).array(field, most);

/**
 * Draws every picture anew as WebP. That proves it is a picture whatever its name says, and leaves out
 * hidden data such as the place where a photo was taken.
 */
export async function saveImage(data: Buffer, visibility: Visibility, size: number) {
  let webp: Buffer;
  try {
    const picture = sharp(data, { limitInputPixels: 50_000_000 });
    const { format } = await picture.metadata();
    if (!["jpeg", "png", "webp", "heif"].includes(format ?? "")) throw new Error("Not a photo");
    webp = await picture
      .rotate()
      .resize(size, size, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 84 })
      .toBuffer();
  } catch {
    throw badRequest("NOT_AN_IMAGE", "Please choose a JPG, PNG or WebP picture.");
  }
  const name = `${randomUUID()}.webp`;
  await db.rows("INSERT INTO uploads (name, is_public, data) VALUES ($1,$2,$3)", [name, visibility === "public", webp]);
  return name;
}

export async function loadImage(name: string, visibility: Visibility) {
  const image = await db.one<{ data: Buffer }>("SELECT data FROM uploads WHERE name = $1 AND is_public = $2", [
    name,
    visibility === "public",
  ]);
  return image?.data;
}
