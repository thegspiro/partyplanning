import { randomUUID } from 'node:crypto';
import multipart, { type MultipartFile } from '@fastify/multipart';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import { currentAdmin } from '../admin/auth.ts';
import { BadRequestError, parseForm, routeId } from '../http/forms.ts';
import {
  CsvFileError,
  forEachField,
  guessMapping,
  MAX_CSV_BYTES,
  planFingerprint,
  planImport,
  readCsv,
  type Mapping,
} from './csv.ts';
import { contactIndex, getImport, recentImports } from './repository.ts';
import { ImportConflictError, type ContactService } from './service.ts';

/** The preview lists this many rows of each kind, so a large file stays readable. */
const PREVIEW_ROWS = 200;
const MAX_FILENAME = 255;
const BASE64_CSV_LENGTH = Math.ceil(MAX_CSV_BYTES / 3) * 4;

const column = z
  .string()
  .regex(/^\d{0,4}$/)
  .default('')
  .transform((value) => (value === '' ? null : Number(value)));

// The file travels in the form between steps, so nothing is kept on the server until the
// import is confirmed. Every step checks it again.
const importForm = z.strictObject({
  csv: z.base64().min(1).max(BASE64_CSV_LENGTH),
  filename: z.string().max(MAX_FILENAME),
  on_match: z.enum(['update', 'skip']),
  import_key: z.uuid().optional(),
  fingerprint: z.hash('sha256').optional(),
  ...forEachField(() => column),
});
type ImportForm = z.output<typeof importForm>;

/** Form fields of a multipart body parsed with attachFieldsToBody. */
function textFields(body: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries((body ?? {}) as Record<string, { value?: unknown }>).map(([name, field]) => [
      name,
      field.value,
    ]),
  );
}

function readForm(body: unknown): ImportForm {
  const form = parseForm(importForm, textFields(body));
  if (!form.success) {
    throw new BadRequestError('This import form is incomplete. Please upload the file again.');
  }
  return form.data;
}

export async function importRoutes(
  app: FastifyInstance,
  { pool, service }: { pool: Pool; service: ContactService },
): Promise<void> {
  /** Imports already confirmed, so a double click cannot import a file twice. */
  const confirmed = new Set<string>();

  await app.register(multipart, {
    attachFieldsToBody: true,
    limits: { fileSize: MAX_CSV_BYTES, files: 1, fields: 20, fieldSize: BASE64_CSV_LENGTH + 1 },
  });

  async function showUpload(reply: FastifyReply, error?: string) {
    return reply.adminView('admin/contacts/import', {
      title: 'Import contacts',
      error,
      imports: await recentImports(pool),
    });
  }

  app.setErrorHandler((error: Error & { code?: string }, _request, reply) => {
    if (error instanceof CsvFileError) return showUpload(reply.code(422), error.message);
    if (error.code === 'FST_REQ_FILE_TOO_LARGE') {
      return showUpload(reply.code(413), 'The file is larger than 2 MB.');
    }
    throw error;
  });

  async function showMapping(
    reply: FastifyReply,
    form: Pick<ImportForm, 'csv' | 'filename' | 'on_match'> & { mapping: Mapping },
    error?: string,
  ) {
    const { header, rows } = readCsv(Buffer.from(form.csv, 'base64'));
    return reply.adminView('admin/contacts/import-mapping', {
      title: 'Match the columns',
      ...form,
      error,
      header,
      example: rows[0]?.cells ?? [],
    });
  }

  async function showPreview(reply: FastifyReply, form: ImportForm, error?: string) {
    const mapping = forEachField((field) => form[field]);
    if (mapping.first_name === null) {
      return showMapping(
        reply.code(422),
        { ...form, mapping },
        'Choose the column that holds first names.',
      );
    }
    const file = readCsv(Buffer.from(form.csv, 'base64'));
    const plan = planImport(file, mapping, form.on_match, await contactIndex(pool));
    return reply.adminView('admin/contacts/import-preview', {
      title: 'Check the import',
      csv: form.csv,
      filename: form.filename,
      onMatch: form.on_match,
      mapping,
      importKey: randomUUID(),
      plan,
      fingerprint: planFingerprint(plan),
      limit: PREVIEW_ROWS,
      error,
    });
  }

  app.get('/', (_request, reply) => showUpload(reply));

  app.post('/', async (request, reply) => {
    const upload = (request.body as { file?: MultipartFile } | undefined)?.file;
    if (upload?.type !== 'file' || upload.filename === '') {
      return showUpload(reply.code(422), 'Choose a CSV file.');
    }
    const content = await upload.toBuffer();
    return showMapping(reply, {
      csv: content.toString('base64'),
      filename: upload.filename.slice(0, MAX_FILENAME),
      on_match: 'update',
      mapping: guessMapping(readCsv(content).header),
    });
  });

  app.post('/preview', (request, reply) => showPreview(reply, readForm(request.body)));

  app.post('/commit', async (request, reply) => {
    const form = readForm(request.body);
    const mapping = forEachField((field) => form[field]);
    const { import_key: key, fingerprint } = form;
    if (key === undefined || fingerprint === undefined || mapping.first_name === null)
      return showPreview(reply, form);
    if (confirmed.has(key)) {
      return showUpload(
        reply.code(409),
        'That import was already confirmed. Its result is listed below once it finishes.',
      );
    }
    confirmed.add(key);
    try {
      const id = await service.importContacts(currentAdmin(request).id, {
        filename: form.filename,
        file: readCsv(Buffer.from(form.csv, 'base64')),
        mapping,
        onMatch: form.on_match,
        fingerprint,
      });
      return await reply.redirect(`/admin/contacts/import/${id}`, 303);
    } catch (error) {
      confirmed.delete(key);
      if (!(error instanceof ImportConflictError)) throw error;
      return showPreview(
        reply.code(409),
        form,
        'The contact list changed in the meantime, so nothing was imported. Check it again.',
      );
    }
  });

  app.get('/:id', async (request, reply) => {
    const id = routeId(request.params);
    const record = id === null ? null : await getImport(pool, id);
    if (!record) {
      reply.callNotFound();
      return reply;
    }
    return reply.adminView('admin/contacts/import-result', { title: 'Import finished', record });
  });
}
