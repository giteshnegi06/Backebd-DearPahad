import { hash, verify } from "@node-rs/argon2";
import { z } from "zod";

// Argon2id with the memory and time cost OWASP recommends.
const options = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

export const hashPassword = (password: string) => hash(password, options);

const unusedHash = hashPassword("nobody has this password");
/** Takes equally long when the account does not exist, so the time does not give that away. */
export async function checkPassword(password: string, stored: string | null | undefined) {
  const matches = await verify(stored ?? (await unusedHash), password);
  return matches && Boolean(stored);
}

export const passwordSchema = z
  .string()
  .min(8, "Use at least 8 characters")
  .max(128)
  .regex(/[A-Za-z]/, "Use at least one letter")
  .regex(/\d/, "Use at least one number")
  .meta({ example: "mountain42air" });
