import { z } from "zod";

/** Normalise to E.164. Bare 10-digit numbers are assumed to be Indian (+91). */
export function normalizePhone(raw: string): string {
  let p = raw.replace(/[\s\-().]/g, "");
  if (/^\d{10}$/.test(p)) p = "+91" + p;
  else if (/^91\d{10}$/.test(p)) p = "+" + p;
  else if (/^0\d{10}$/.test(p)) p = "+91" + p.slice(1);
  return p;
}

export const phoneSchema = z.string().transform(normalizePhone).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, "invalid phone"));
export const emailSchema = z.string().trim().toLowerCase().email();

export const contactsSchema = z.object({
  student_name: z.string().trim().min(1).max(120),
  student_phone: phoneSchema.nullish().or(z.literal("").transform(() => null)),
  parent_name: z.string().trim().min(1).max(120),
  parent_phone: phoneSchema,
  parent_email: emailSchema,
});
export type Contacts = z.infer<typeof contactsSchema>;
