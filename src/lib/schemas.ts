import { z } from "zod";

export const uuid = z.uuid();
export const idParams = z.object({ id: uuid });
export const email = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email("Enter a valid email address").max(254))
  .meta({ example: "asha@example.com" });
/** Indian mobile number, with or without +91 or 0. Saved as 10 digits. */
export const phone = z
  .string()
  .transform((text) => text.replace(/[\s-]/g, "").replace(/^(\+?91|0)(?=\d{10}$)/, ""))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit mobile number"))
  .meta({ example: "9876543210" });
export const pincode = z
  .string()
  .trim()
  .regex(/^[1-9]\d{5}$/, "Enter a valid 6-digit PIN code")
  .meta({ example: "248001" });
export const text = (max: number, min = 1) => z.string().trim().min(min).max(max);
export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => value || null);
export const rupees = z.number().min(0).max(1_000_000).multipleOf(0.01);
export const date = z.iso.date().meta({ example: "2027-02-15" });
export const time = z.iso.datetime();

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const message = z.object({ message: z.string() });
export const done = (text: string) => ({ message: text });
