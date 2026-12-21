import { z } from 'zod';

export type FieldErrors = Partial<Record<string, string>>;

export type FormResult<T> = { success: true; data: T } | { success: false; errors: FieldErrors };

/** Validates a submitted form. The CSRF field is already checked, so it is left out. */
export function parseForm<T extends z.ZodType>(schema: T, body: unknown): FormResult<z.output<T>> {
  const fields = Object.fromEntries(
    Object.entries((body ?? {}) as Record<string, unknown>).filter(([name]) => name !== '_csrf'),
  );
  const result = schema.safeParse(fields);
  if (result.success) return { success: true, data: result.data };
  const errors: FieldErrors = {};
  for (const issue of result.error.issues) {
    errors[String(issue.path[0] ?? 'form')] ??= issue.message;
  }
  return { success: false, errors };
}

/** A bad address or query string, shown to the visitor as a 400 page. */
export class BadRequestError extends Error {
  override name = 'BadRequestError';
  statusCode = 400;
}

export function parseQuery<T extends z.ZodType>(schema: T, query: unknown): z.output<T> {
  const result = schema.safeParse(query);
  if (!result.success) throw new BadRequestError('This address is not valid.');
  return result.data;
}

/** Trims, and turns the line endings browsers send into plain newlines. */
export function cleanText(value: string): string {
  return value.replace(/\r\n?/g, '\n').trim();
}

/** For values edited in one-line boxes, which would silently drop a line break. */
export function cleanLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Text where blank means "not given". Missing fields count as blank. */
export function optionalText(maxLength: number, clean = cleanText) {
  return z
    .string()
    .default('')
    .transform(clean)
    .pipe(z.string().max(maxLength, `Use at most ${maxLength} characters.`))
    .transform((value) => (value === '' ? null : value));
}

export const idText = z
  .string()
  .regex(/^[1-9]\d{0,14}$/)
  .transform(Number);

/** The numeric :id of a route, or null when it is not one. */
export function routeId(params: unknown): number | null {
  return z.object({ id: idText }).safeParse(params).data?.id ?? null;
}
