import { z } from "zod";

/**
 * Password policy for every NEWLY set password (self-service change, reset,
 * admin create/reset) — NIST SP 800-63B style: length over composition rules,
 * plus a deny-list of the most common / breached passwords and the account's
 * own email. The login path never applies this (it must accept whatever was
 * set before); only new passwords must clear the bar.
 *
 * The web mirrors MIN_PASSWORD_LENGTH in `apps/web/src/constants/validations.ts`
 * so the form shows the error before the request — keep them in step.
 */
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200;

/** Shape-only schema (length). Context checks (email, deny-list) run in {@link passwordWeakness}. */
export const PasswordPolicy = z
  .string()
  .min(MIN_PASSWORD_LENGTH, { message: "password.tooShort" })
  .max(MAX_PASSWORD_LENGTH, { message: "password.tooLong" });

// Lower-cased. The top of the well-known breach corpora plus app-specific words;
// anything shorter than MIN_PASSWORD_LENGTH is already rejected by length.
const COMMON = new Set<string>([
  "123456789012", "1234567890123", "12345678901234", "123456789abc", "1q2w3e4r5t6y", "1qaz2wsx3edc",
  "qwertyuiopas", "qwertyuiop123", "qwerty123456", "qwertyuiop12", "asdfghjklzxc", "zxcvbnm12345",
  "password1234", "password12345", "password123!", "password2024", "password2025", "password2026", "password2027",
  "passw0rd1234", "p@ssw0rd1234", "p@ssword1234", "iloveyou1234", "letmein12345", "welcome12345",
  "welcome2024!", "welcome2025!", "welcome2026!", "administrator", "admin1234567", "adminadmin12",
  "changeme1234", "changemenow!", "trustno1trustno1", "football1234", "baseball1234", "monkey123456",
  "dragon123456", "sunshine1234", "princess1234", "superman1234", "michael12345", "shadow123456",
  "master123456", "abcdefghijkl", "abcd12345678", "aaaaaaaaaaaa", "111111111111", "000000000000",
  "billybilly12", "billy1234567", "billyinvoice", "invoice12345", "fattura12345",
  "correcthorsebatterystaple",
]);

export type PasswordWeakness = "tooShort" | "tooLong" | "common" | "containsEmail" | "repetitive";

/**
 * Why a candidate password is unacceptable, or `null` when it passes. Context
 * aware: the account email's local part (and the whole address) may not appear
 * in the password.
 */
export const passwordWeakness = (password: string, ctx: { email?: string } = {}): PasswordWeakness | null => {
  if (password.length < MIN_PASSWORD_LENGTH) return "tooShort";
  if (password.length > MAX_PASSWORD_LENGTH) return "tooLong";
  const lower = password.toLowerCase();
  if (COMMON.has(lower)) return "common";
  // One or two distinct characters (e.g. "aaaaaaaaaaaa", "abababababab").
  if (new Set(lower).size <= 2) return "repetitive";
  const email = ctx.email?.toLowerCase().trim();
  if (email) {
    const local = email.split("@")[0] ?? "";
    if (lower.includes(email) || (local.length >= 4 && lower.includes(local))) return "containsEmail";
  }
  return null;
};
