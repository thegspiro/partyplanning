import type { RsvpField } from './fields.ts';
import {
  answerName,
  formFingerprint,
  formPeople,
  MAX_MESSAGE_LENGTH,
  type FormPerson,
  type FormValues,
  type RsvpFormSpec,
} from './form.ts';

interface QuestionView {
  name: string;
  field: RsvpField;
}

interface PersonView extends FormPerson {
  questions: QuestionView[];
}

/** What views/rsvp/form.eta needs to draw the form, for guests and for admins. */
export interface RsvpFormView {
  form: {
    version: number;
    fingerprint: string;
    values: FormValues;
    errors: Record<string, string>;
    replies: RsvpFormSpec['replies'];
    members: PersonView[];
    plusOnes: PersonView[];
    countOnly: boolean;
    nameRequired: boolean;
    questions: QuestionView[];
    guestListVisibility: RsvpFormSpec['guestListVisibility'];
    maxMessageLength: number;
  };
}

export function rsvpFormView(
  spec: RsvpFormSpec,
  state: { version: number; values: FormValues; errors: Record<string, string> },
): RsvpFormView {
  const questions = (scope: RsvpField['scope'], slot: string) =>
    spec.fields
      .filter((field) => field.scope === scope)
      .map((field) => ({ name: answerName(field, slot), field }));
  const withQuestions = (person: FormPerson) => ({
    ...person,
    questions: questions('each_attendee', person.slot),
  });
  const people = formPeople(spec);
  return {
    form: {
      ...state,
      fingerprint: formFingerprint(spec),
      replies: spec.replies,
      members: people.members.map(withQuestions),
      plusOnes: people.plusOnes.map(withQuestions),
      countOnly: spec.plusOneNames === 'count_only',
      nameRequired: spec.plusOneNames === 'required',
      questions: questions('invite', ''),
      guestListVisibility: spec.guestListVisibility,
      maxMessageLength: MAX_MESSAGE_LENGTH,
    },
  };
}
