import { readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

const statements = readFileSync(new URL('../../drizzle/0036_turn_response_request_size.sql', import.meta.url), 'utf8')
  .split('--> statement-breakpoint')
  .map(statement => statement.trim())
  .filter(statement => statement.length > 0);

describe('turn response request size migration', () => {
  it('backfills existing rows with 0, so no pre-migration step anchors the compaction trigger', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE turn_responses_v2 (
          id INTEGER PRIMARY KEY,
          requested_at INTEGER NOT NULL,
          entries TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL
        );
      `);
      db.prepare(`INSERT INTO turn_responses_v2 (id, requested_at, entries, input_tokens, output_tokens)
        VALUES (1, 100, '[]', 250000, 4000)`).run();

      for (const statement of statements) db.exec(statement);

      expect(db.prepare(`SELECT request_input_tokens AS prompt, context_through_ms AS through,
        compaction_cursor_ms AS cursor FROM turn_responses_v2 WHERE id = 1`).get())
        .toEqual({ prompt: 0, through: 0, cursor: 0 });
      expect(() => db.prepare(`INSERT INTO turn_responses_v2
        (id, requested_at, entries, input_tokens, output_tokens, request_input_tokens)
        VALUES (2, 200, '[]', 1, 1, NULL)`).run()).toThrow();
    } finally {
      db.close();
    }
  });
});
