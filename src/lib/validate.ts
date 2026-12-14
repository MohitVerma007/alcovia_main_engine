import { z } from 'zod';

export function normalizePhone(phone: string): string {
  const compact = phone.trim().replace(/[\s().-]/g, '');
  if (/^\d{10}$/.test(compact)) return `+91${compact}`;
  if (/^\+\d{8,15}$/.test(compact) && compact[1] !== '0') return compact;
  throw new Error('Phone number must be a valid E.164 number or a 10-digit Indian number');
}

const phoneSchema = z.string().transform((phone, context) => {
  try {
    return normalizePhone(phone);
  } catch (error) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: error instanceof Error ? error.message : 'Invalid phone number' });
    return z.NEVER;
  }
});

export const contactsSchema = z.object({
  student_name: z.string().trim().min(1),
  student_phone: phoneSchema.optional(),
  parent_name: z.string().trim().min(1),
  parent_phone: phoneSchema,
  parent_email: z.string().trim().email().transform((email) => email.toLowerCase()),
});

export type Contacts = z.infer<typeof contactsSchema>;
