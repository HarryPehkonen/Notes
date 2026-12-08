/**
 * The format filter, on the pure query builder.
 *
 * `format` is a column with a CHECK constraint, not a tag. That is the whole
 * point: the parallel tag said 7 notes while the column said 12, and nothing
 * could notice. A filter that reads the column cannot drift.
 *
 * These run without a database, the same way the tag-filter tests do.
 */
import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  buildNotesCountQuery,
  buildNotesListQuery,
} from "../../server/database/client.js";

Deno.test("no format filter leaves the query unfiltered", () => {
  const { query } = buildNotesListQuery(7, {});
  assertEquals(query.includes("n.format"), false);
});

Deno.test("format=groff adds a parameterised predicate", () => {
  const { query, params } = buildNotesListQuery(7, { format: "groff" });
  assert(query.includes("AND n.format = $2"), `query was: ${query}`);
  assertEquals(params[1], "groff");
  // The value is a bound parameter, never spliced into the SQL text.
  assertEquals(query.includes("groff"), false);
});

Deno.test("the count query carries the same filter as the list", () => {
  const list = buildNotesListQuery(7, { format: "markdown" });
  const count = buildNotesCountQuery(7, { format: "markdown" });
  assert(list.query.includes("n.format = $2"));
  assert(count.query.includes("n.format = $2"), `count was: ${count.query}`);
  assertEquals(count.params, [7, "markdown"]);
  assertEquals(list.params.slice(0, 2), [7, "markdown"]);
});

Deno.test("format composes with tag filters without breaking numbering", () => {
  const { query, params } = buildNotesListQuery(7, { format: "groff", tags: [3] });
  assertEquals(params[0], 7);
  assertEquals(params[1], "groff");
  // The tag parameter must follow the format one, not overwrite its slot.
  assert(query.includes("$3"), `query was: ${query}`);
  assertEquals(params.length >= 3, true);
});

Deno.test("an unknown format is not honoured by the builder", () => {
  // Defence in depth: the API answers 400 first, but the builder must never
  // interpolate or honour a value it does not recognise.
  const { query } = buildNotesListQuery(7, { format: "grff" });
  assertEquals(query.includes("n.format"), false);
});
