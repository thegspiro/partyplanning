import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import type { AdminAuth } from '../admin/auth.ts';
import { RequestError } from '../http/errors.ts';
import { parseForm, type FieldErrors } from '../http/forms.ts';
import { partyChanges } from '../parties/change.ts';
import { requireOpenParty, requireParty } from '../parties/lookup.ts';
import { SERVING_STYLES, type Party } from '../parties/party.ts';
import { saveFoodSettings } from '../parties/repository.ts';
import { courseIsAsked, courseValues, parseCourse } from './courses.ts';
import type { RsvpField } from './fields.ts';
import {
  deleteUnansweredField,
  insertCourse,
  listFields,
  moveField,
  setPotluckAsked,
  updateCourse,
} from './repository.ts';

const box = z
  .literal('on')
  .optional()
  .transform((value) => value === 'on');
const settingsForm = z.strictObject({
  servingStyle: z
    .enum(['', ...SERVING_STYLES], { error: 'Choose one of the options.' })
    .transform((value) => (value === '' ? null : value)),
  askPotluck: box,
  showPotluck: box,
});

interface PartyRoute {
  Params: { slug: string };
}
interface CourseRoute {
  Params: { slug: string; key: string };
}

/** The Food page of a party: how food is served, the menu, and the potluck list. */
export function foodPages(pool: Pool): AdminPages {
  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      registerRoutes(app, auth, pool);
    },
  };
}

function registerRoutes(app: FastifyInstance, auth: AdminAuth, pool: Pool): void {
  const foodPath = (party: Party) => `/admin/parties/${party.slug}/food`;
  const change = partyChanges(pool, auth);

  async function requireCourse(party: Party, key: string): Promise<RsvpField> {
    const course = (await listFields(pool, party.id)).find(
      (field) => field.key === key && field.purpose === 'course',
    );
    if (!course) throw new RequestError(404, 'This course does not exist.');
    return course;
  }

  async function foodPage(
    reply: FastifyReply,
    party: Party,
    submitted?: { values: Record<string, unknown>; errors: FieldErrors },
  ) {
    const fields = await listFields(pool, party.id);
    return reply.adminView('admin/food/show', {
      title: 'Food',
      party,
      askPotluck: fields.some(({ purpose, isHidden }) => purpose === 'potluck' && !isHidden),
      courses: fields
        .filter(({ purpose }) => purpose === 'course')
        .map((course) => ({ ...course, asked: courseIsAsked(course) })),
      values: submitted?.values ?? {
        ...(party.servingStyle === 'plated' || party.servingStyle === 'mixed' ? { ask: 'on' } : {}),
        required: 'on',
      },
      errors: submitted?.errors ?? {},
    });
  }

  function coursePage(
    reply: FastifyReply,
    party: Party,
    course: RsvpField,
    values: Record<string, unknown>,
    errors: FieldErrors = {},
  ) {
    return reply.adminView('admin/food/edit', {
      title: 'Edit course',
      party,
      course,
      values,
      errors,
    });
  }

  app.get<PartyRoute>('/:slug/food', async (request, reply) =>
    foodPage(reply, await requireParty(pool, request.params.slug)),
  );

  app.post<PartyRoute>('/:slug/food', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const form = parseForm(settingsForm, request.body);
    if (!form.success) throw new RequestError(422, 'Choose how food is served and save again.');
    const { askPotluck, ...settings } = form.data;
    await change(request, party, 'party.food_update', async (connection) => {
      await saveFoodSettings(connection, party.id, settings);
      await setPotluckAsked(connection, party.id, askPotluck);
      return form.data;
    });
    return reply.redirect(foodPath(party), 303);
  });

  app.post<PartyRoute>('/:slug/food/courses', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const values = submittedValues(request);
    const parsed = parseCourse(values);
    if (!parsed.ok) return foodPage(reply.code(422), party, { values, errors: parsed.errors });
    await change(request, party, 'party.course_add', async (connection) => ({
      fieldId: await insertCourse(connection, party.id, parsed.course),
    }));
    return reply.redirect(foodPath(party), 303);
  });

  app.get<CourseRoute>('/:slug/food/courses/:key', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const course = await requireCourse(party, request.params.key);
    return coursePage(reply, party, course, courseValues(course));
  });

  app.post<CourseRoute>('/:slug/food/courses/:key', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const course = await requireCourse(party, request.params.key);
    const values = submittedValues(request);
    const parsed = parseCourse(values);
    if (!parsed.ok) return coursePage(reply.code(422), party, course, values, parsed.errors);
    await change(request, party, 'party.course_update', async (connection) => {
      await updateCourse(connection, course.id, parsed.course);
      return { fieldId: course.id };
    });
    return reply.redirect(foodPath(party), 303);
  });

  app.post<CourseRoute>('/:slug/food/courses/:key/remove', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const course = await requireCourse(party, request.params.key);
    await change(request, party, 'party.course_remove', async (connection) => {
      if (!(await deleteUnansweredField(connection, course.id))) {
        throw new RequestError(
          409,
          'Guests have already chosen from this course, so it cannot be removed. To take it off the menu, edit it and clear its options.',
        );
      }
      return { fieldId: course.id, name: course.label };
    });
    return reply.redirect(foodPath(party), 303);
  });

  for (const [path, step] of [
    ['up', -1],
    ['down', 1],
  ] as const) {
    app.post<CourseRoute>(`/:slug/food/courses/:key/${path}`, async (request, reply) => {
      const party = await requireOpenParty(pool, request.params.slug);
      const course = await requireCourse(party, request.params.key);
      await change(request, party, 'party.course_move', async (connection) => ({
        fieldId: course.id,
        to: await moveField(connection, party.id, course, step),
      }));
      return reply.redirect(foodPath(party), 303);
    });
  }
}

function submittedValues(request: FastifyRequest): Record<string, unknown> {
  const values = { ...(request.body as Record<string, unknown> | undefined) };
  delete values['_csrf'];
  return values;
}
