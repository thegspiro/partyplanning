import multipart, { type MultipartFile } from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'mysql2/promise';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import type { FieldErrors } from '../http/forms.ts';
import { requireOpenParty, requireParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import { updateTheme } from '../parties/repository.ts';
import { sendThemeFile } from './files.ts';
import { MAX_IMAGE_BYTES, ThemeImageError, themeImages } from './images.ts';
import {
  ALL_ELEMENTS,
  SHARED_ELEMENTS,
  THEME_KEYS,
  THEME_TEMPLATES,
  type ThemeElement,
} from './templates.ts';
import { parseThemeForm, removeBox, themeValues, type Theme } from './theme.ts';

const IMAGE_KEYS = ALL_ELEMENTS.filter(({ kind }) => kind === 'image').map(({ key }) => key);

const withRemoveBox = (elements: readonly ThemeElement[]) =>
  elements.map((element) => ({ ...element, removeBox: removeBox(element.key) }));

/** The controls of the page. Those of a template show only while it is picked. */
const GROUPS = [
  { template: null, name: 'Words and card', elements: withRemoveBox(SHARED_ELEMENTS) },
  ...THEME_KEYS.map((key) => ({
    template: key,
    name: THEME_TEMPLATES[key].name,
    elements: withRemoveBox(THEME_TEMPLATES[key].elements),
  })),
];

interface PartyRoute {
  Params: { slug: string };
}
interface FileRoute {
  Params: { slug: string; file: string };
}

/** The Invitation design page of a party. */
export function themePages(pool: Pool, uploadDir: string): AdminPages {
  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => registerRoutes(app, auth, pool, uploadDir),
  };
}

async function registerRoutes(
  app: FastifyInstance,
  auth: AdminAuth,
  pool: Pool,
  uploadDir: string,
): Promise<void> {
  const images = themeImages(uploadDir);
  const themePath = (party: Party) => `/admin/parties/${party.slug}/theme`;

  await app.register(multipart, {
    attachFieldsToBody: true,
    limits: {
      fileSize: MAX_IMAGE_BYTES,
      files: IMAGE_KEYS.length,
      fields: ALL_ELEMENTS.length + 10,
      fieldSize: 1000,
    },
  });

  function themePage(
    reply: FastifyReply,
    party: Party,
    page: {
      values?: Record<string, unknown>;
      errors?: FieldErrors;
      updatedAt?: string;
      saved?: boolean;
    } = {},
  ): FastifyReply {
    return reply.adminView('admin/parties/theme', {
      title: 'Invitation design',
      party,
      path: themePath(party),
      updatedAt: page.updatedAt ?? party.updatedAt.toISOString(),
      templates: THEME_KEYS.map((key) => [key, THEME_TEMPLATES[key].name]),
      groups: GROUPS,
      images: party.theme.settings,
      values: page.values ?? {
        template: party.theme.template ?? 'none',
        ...themeValues(party.theme),
      },
      errors: page.errors ?? {},
      saved: page.saved ?? false,
    });
  }

  app.setErrorHandler(async (error: Error & { code?: string }, request, reply) => {
    if (error.code !== 'FST_REQ_FILE_TOO_LARGE') throw error;
    const { slug } = request.params as PartyRoute['Params'];
    return themePage(reply.code(413), await requireParty(pool, slug), {
      errors: { form: 'Nothing is saved, because a picture is larger than 10 MB.' },
    });
  });

  app.get<PartyRoute & { Querystring: { saved?: string } }>(
    '/:slug/theme',
    async (request, reply) =>
      themePage(reply, await requireParty(pool, request.params.slug), {
        saved: request.query.saved === '1',
      }),
  );

  app.get<FileRoute>('/:slug/theme/:file', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    const { file } = request.params;
    return sendThemeFile(reply, images, { theme: party.theme, file, path: themePath(party) });
  });

  app.post<PartyRoute>('/:slug/theme', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const { fields, updatedAt, uploads } = submittedTheme(request);
    const refuse = (status: number, errors: FieldErrors) =>
      themePage(reply.code(status), party, { values: fields, errors, updatedAt });

    const parsed = parseThemeForm(fields);
    if (!parsed.success) return refuse(422, parsed.errors);
    const conflict = (latest: Party) =>
      themePage(reply.code(409), latest, {
        values: fields,
        errors: {
          form: 'This party was changed after you opened this page. Your version is below and is not saved. Save again to replace the other change, and choose any new pictures again.',
        },
      });
    if (updatedAt !== party.updatedAt.toISOString()) return conflict(party);

    const { theme, removedImages } = parsed.data;
    const added: string[] = [];
    let saved = false;
    try {
      for (const key of IMAGE_KEYS) {
        const upload = uploads.get(key);
        const current = removedImages.includes(key) ? undefined : party.theme.settings[key];
        if (upload) {
          try {
            theme.settings[key] = await images.save(await upload.toBuffer());
          } catch (error) {
            if (!(error instanceof ThemeImageError)) throw error;
            return await refuse(422, { [key]: error.message });
          }
          added.push(theme.settings[key]);
        } else if (current !== undefined) {
          theme.settings[key] = current;
        }
      }
      saved = await saveTheme(request, party, theme);
    } finally {
      if (!saved) await Promise.all(added.map(images.discard));
    }
    if (!saved) return conflict(await requireOpenParty(pool, party.slug));
    return reply.redirect(`${themePath(party)}?saved=1`, 303);
  });

  function saveTheme(request: FastifyRequest, party: Party, theme: Theme): Promise<boolean> {
    return inTransaction(pool, async (connection) => {
      if (!(await updateTheme(connection, party, theme))) return false;
      await auth.recordAudit(connection, {
        adminId: currentAdmin(request).id,
        action: 'party.theme_update',
        entityType: 'party',
        entityId: party.id,
        details: { slug: party.slug, template: theme.template },
      });
      return true;
    });
  }
}

/** Splits a multipart body into its text fields and the pictures that were chosen. */
function submittedTheme(request: FastifyRequest) {
  const uploads = new Map<string, MultipartFile>();
  const fields: Record<string, unknown> = {};
  for (const [name, part] of Object.entries((request.body ?? {}) as Record<string, unknown>)) {
    if (name === '_csrf') continue;
    const { type, value } = part as { type?: string; value?: unknown };
    if (type !== 'file') {
      fields[name] = value;
    } else if (IMAGE_KEYS.includes(name)) {
      const file = part as MultipartFile;
      // A file box that was left empty arrives as a file without a name.
      if (file.filename) uploads.set(name, file);
    }
  }
  const { updatedAt } = fields;
  delete fields['updatedAt'];
  return { fields, uploads, updatedAt: typeof updatedAt === 'string' ? updatedAt : '' };
}
