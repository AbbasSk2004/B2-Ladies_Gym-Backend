/**
 * SQL LIKE wildcard escaping for user input.
 *
 * When user-provided text is used in a LIKE pattern, literal characters `%`,
 * `_`, and `\` must be escaped, or they are interpreted as wildcards:
 *   - `%` matches any sequence of zero or more characters
 *   - `_` matches exactly one character
 *   - `\` is the escape character itself
 *
 * This function escapes those three characters so the pattern matches them
 * literally. Use it wherever user input becomes a LIKE pattern, and pair it
 * with `ESCAPE '\'` in the SQL (which is PostgreSQL's default, but stating it
 * explicitly makes the choice visible).
 *
 * INCORRECT:
 * ```sql
 * WHERE name LIKE '%' || $userInput || '%'
 * ```
 * If `$userInput` is `"50%"`, this matches `"50"`, `"500"`, `"50abc"`, etc.
 *
 * CORRECT:
 * ```sql
 * WHERE name LIKE '%' || $escapedInput || '%' ESCAPE '\'
 * ```
 * Now `"50%"` matches only the literal string `"50%"`.
 *
 * @param input The user-provided search term
 * @returns The input with `\`, `%`, and `_` escaped for use in LIKE
 */
export function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}
