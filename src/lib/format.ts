import { env } from "../config/env.js";

export const toRupees = (paise: number) => paise / 100;
export const toPaise = (rupees: number) => Math.round(rupees * 100);
export const formatRupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;

/** Uploaded pictures become full addresses. The shop's own ones (/images/…) stay as they are. */
export const imageUrl = (src: string | null) => (src?.startsWith("/uploads/") ? env.API_URL + src : src);
/** The reverse, for what the admin panel sends back. */
export const storedImage = (src: string | null | undefined) =>
  src?.startsWith(`${env.API_URL}/uploads/`) ? src.slice(env.API_URL.length) : (src ?? null);

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Makes user text safe inside LIKE. */
export const likeText = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

export function toCsv(header: string[], rows: unknown[][]) {
  const cell = (value: unknown) => {
    let text = value === null || value === undefined ? "" : String(value);
    // Spreadsheets run cells that start with these characters as formulas.
    if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return "\uFEFF" + [header, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
}

/** The day `days` working days later (Monday to Saturday), as YYYY-MM-DD in Indian time. */
export function addWorkingDays(from: Date, days: number) {
  const date = new Date(from.getTime() + 5.5 * 3_600_000);
  for (let left = days; left > 0; ) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (date.getUTCDay() !== 0) left--;
  }
  return date.toISOString().slice(0, 10);
}
export const indianToday = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
