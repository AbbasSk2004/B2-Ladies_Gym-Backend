import { Pool } from 'pg';

/**
 * The three member-search indexes carry a PostgreSQL OPERATOR CLASS.
 *
 * WHY THIS TEST EXISTS
 * --------------------
 * Prisma ORM 8's contract IR has exactly these index fields — `expression`,
 * `columns`, `name`, `type`, `unique`, `where`. There is no operator-class
 * channel anywhere in the toolchain.
 *
 * So when the contract was adopted from this database, three indexes came back
 * without the clause that makes them useful:
 *
 *   - `users_phone_normalized_prefix_idx` — `phone_normalized text_pattern_ops`
 *     (serves the `LIKE '961%'` phone prefix search)
 *   - `users_name_trgm_idx` — `gin_trgm_ops` on the lowercased full name
 *     (serves the `LIKE '%term%'` name search)
 *   - `users_display_name_trgm_idx` — partial, `gin_trgm_ops` on
 *     `lower(display_name)` where `display_name IS NOT NULL`
 *
 * The indexes survive because `contract.prisma` adopts each one by name with
 * `map:`, so `db update` plans no operations against them. But **name-only
 * adoption is exactly why nothing else catches the loss**: a column-list index
 * adopted by `map:` has no SQL body to byte-compare, so `prisma db verify
 * --strict` reports the schema as matching while the operator class is gone.
 *
 * `db verify --strict` passing is therefore NOT evidence that these are intact.
 * This test reads the catalogs directly and is the only thing that is.
 *
 * WHY IT MATTERS
 * --------------
 * The database collation is `en_US.utf8`, not `C`. Under that collation a plain
 * btree cannot serve a prefix `LIKE`, and `LIKE '%term%'` cannot use a btree at
 * all — without the operator class the planner falls back to a sequential scan
 * of `users` on every member search. The behaviour is identical; only the
 * performance silently disappears.
 */

interface IndexFacts {
  method: string;
  unique: boolean;
  predicate: string | null;
  definition: string;
}

const pool = new Pool({ connectionString: process.env['TEST_DATABASE_URL'] });

async function indexFacts(name: string): Promise<IndexFacts | null> {
  const { rows } = await pool.query<{
    method: string;
    is_unique: boolean;
    predicate: string | null;
    definition: string;
  }>(
    `
    SELECT
      am.amname                                AS method,
      ix.indisunique                           AS is_unique,
      pg_get_expr(ix.indpred, ix.indrelid)     AS predicate,
      pg_get_indexdef(ix.indexrelid)           AS definition
    FROM pg_index ix
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_am am   ON am.oid = i.relam
    WHERE t.relname = 'users' AND i.relname = $1
    `,
    [name],
  );

  const row = rows[0];
  if (!row) return null;
  return {
    method: row.method,
    unique: row.is_unique,
    predicate: row.predicate,
    definition: row.definition,
  };
}

describe('member-search indexes keep their operator classes', () => {
  afterAll(async () => {
    await pool.end();
  });

  it('users_phone_normalized_prefix_idx is a btree with text_pattern_ops', async () => {
    const index = await indexFacts('users_phone_normalized_prefix_idx');

    expect(index).not.toBeNull();
    expect(index!.method).toBe('btree');
    // Not unique — `users_phone_normalized_key` is the uniqueness.
    expect(index!.unique).toBe(false);
    expect(index!.predicate).toBeNull();
    // The clause a non-C collation needs for a prefix LIKE.
    expect(index!.definition).toContain('text_pattern_ops');
  });

  it('users_name_trgm_idx is a gin index with gin_trgm_ops', async () => {
    const index = await indexFacts('users_name_trgm_idx');

    expect(index).not.toBeNull();
    expect(index!.method).toBe('gin');
    expect(index!.unique).toBe(false);
    expect(index!.predicate).toBeNull();
    expect(index!.definition).toContain('gin_trgm_ops');
    // Must stay on the lowercased concatenation — the search lowercases too.
    expect(index!.definition).toContain('lower(');
  });

  it('users_display_name_trgm_idx is a partial gin index with gin_trgm_ops', async () => {
    const index = await indexFacts('users_display_name_trgm_idx');

    expect(index).not.toBeNull();
    expect(index!.method).toBe('gin');
    expect(index!.unique).toBe(false);
    expect(index!.definition).toContain('gin_trgm_ops');
    // The partial predicate is part of the definition, not decoration: without
    // it the index would also have to cover rows the search can never match.
    expect(index!.predicate).not.toBeNull();
    expect(index!.predicate).toContain('display_name IS NOT NULL');
  });

  it('the plain unique keys are NOT what serves these searches', async () => {
    // Guards the reasoning above: if this ever became a trigram or opclass
    // index the three tests would be redundant rather than load-bearing.
    const phoneKey = await indexFacts('users_phone_normalized_key');

    expect(phoneKey).not.toBeNull();
    expect(phoneKey!.unique).toBe(true);
    expect(phoneKey!.definition).not.toContain('text_pattern_ops');
  });
});
