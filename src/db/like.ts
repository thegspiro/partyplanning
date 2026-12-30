/** A LIKE pattern for text that contains the search as it was typed. */
export function containsPattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, '\\$&')}%`;
}
