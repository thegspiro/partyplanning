import type { Connection } from 'mysql2/promise';
import { insertCourse, setPotluckAsked } from '../rsvp/repository.ts';
import type { FoodSettings } from './party.ts';
import { saveFoodSettings } from './repository.ts';

export interface StartingPoint {
  key: string;
  name: string;
  summary: string;
  /** What the new party form shows first, over the usual defaults. Blank unticks a box. */
  form: Record<string, string>;
  food: FoodSettings;
  askPotluck: boolean;
  /** Courses without options yet, which guests do not see. */
  courses: string[];
  /** The page to fill in next, below the party's address. */
  next: string;
}

/** Ready-made settings for new parties. Everything they set can be changed afterwards. */
export const STARTING_POINTS: readonly StartingPoint[] = [
  {
    key: 'dinner',
    name: 'Dinner party',
    summary: 'A plated meal with starter, main and dessert to fill in. Guests reply yes or no.',
    form: { offerMaybe: '' },
    food: { servingStyle: 'plated', showPotluck: false },
    askPotluck: false,
    courses: ['Starter', 'Main', 'Dessert'],
    next: '/food',
  },
  {
    key: 'birthday',
    name: 'Birthday',
    summary: 'A buffet, and a reminder to mention kids, gifts and parking.',
    form: {},
    food: { servingStyle: 'buffet', showPotluck: false },
    askPotluck: false,
    courses: [],
    next: '/details?suggest=birthday',
  },
  {
    key: 'potluck',
    name: 'Potluck',
    summary: 'Guests say what they are bringing and see what others bring.',
    form: {},
    food: { servingStyle: 'potluck', showPotluck: true },
    askPotluck: true,
    courses: [],
    next: '/food',
  },
];

export function findStartingPoint(key: unknown): StartingPoint | undefined {
  return STARTING_POINTS.find((candidate) => candidate.key === key);
}

/** Gives a party that was just made the food settings of its starting point. */
export async function applyStartingPoint(
  connection: Connection,
  partyId: number,
  { food, askPotluck, courses }: StartingPoint,
): Promise<void> {
  await saveFoodSettings(connection, partyId, food);
  await setPotluckAsked(connection, partyId, askPotluck);
  for (const label of courses) {
    await insertCourse(connection, partyId, {
      label,
      helpText: null,
      required: true,
      options: { choices: [], ask: true },
    });
  }
}
