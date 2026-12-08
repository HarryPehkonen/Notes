/**
 * PostgreSQL Database Client for Notes App
 * Minimal wrapper around Deno's postgres driver
 */

import { Pool } from "https://deno.land/x/postgres@v0.17.0/mod.ts";
import { buildTagFilterClause } from "../api/tag-filter.js";
import { derivedNoteFields, normalizeNoteFormat } from "../groff/note-format.js";

/**
 * @typedef {Object} User
 * @property {number} id
 * @property {string} email
 * @property {string} name
 * @property {string} picture
 * @property {Date} created_at
 * @property {Date} updated_at
 * @property {Object} preferences
 */

/**
 * @typedef {Object} Note
 * @property {number} id
 * @property {number} user_id
 * @property {string} title
 * @property {string} content
 * @property {boolean} is_pinned
 * @property {boolean} is_archived
 * @property {Date} created_at
 * @property {Date} updated_at
 * @property {string[]} tags
 */

/**
 * @typedef {Object} Tag
 * @property {number} id
 * @property {number} user_id
 * @property {string} name
 * @property {string} color
 */

/**
 * Strip markdown formatting for plain text search
 * @param {string} markdown - Markdown text
 * @returns {string} Plain text
 */
export function stripMarkdown(markdown) {
  if (!markdown) return "";
  return markdown
    .replace(/#{1,6}\s/g, "") // Headers
    // Emphasis markers, but only where they really delimit emphasis. The
    // blanket [*_~`] strip this replaces also ate the underscore inside
    // identifiers: "std::size_t" was indexed as "std::sizet", so a search for
    // size_t could not find a C++ note. CommonMark agrees -- a marker inside a
    // word is literal text.
    .replace(/(?<![A-Za-z0-9_])(\*{1,3}|_{1,3})(?=\S)([\s\S]*?\S)\1(?![A-Za-z0-9_])/g, "$2")
    .replace(/(?<![A-Za-z0-9])(~{1,2})(?=\S)([\s\S]*?\S)\1(?![A-Za-z0-9])/g, "$2") // Strikethrough
    .replace(/`/g, "") // Backticks
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // Links
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1") // Images
    .replace(/```[\s\S]*?```/g, "") // Code blocks
    .replace(/`[^`]+`/g, "") // Inline code
    .replace(/^\s*[-*+]\s/gm, "") // Lists
    .replace(/^\s*\d+\.\s/gm, "") // Numbered lists
    .replace(/\n{2,}/g, "\n") // Multiple newlines
    .trim();
}

/**
 * Report what a projection could not carry over.
 *
 * A projection that silently drops a request the reader can see in the source is
 * worse than one that says so, and the projection is what the app reads, so this
 * is the only place it can be said.
 *
 * @param {string[]} warnings - Line-numbered warnings from the projection
 * @param {number} [noteId] - The note, when it is known
 */
function logProjectionWarnings(warnings, noteId) {
  if (!warnings || warnings.length === 0) return;
  const where = noteId === undefined ? "new note" : `note #${noteId}`;
  console.warn(
    `groff projection (${where}) dropped ${warnings.length}: ${warnings.join("; ")}`,
  );
}

/**
 * Build a prefix-matching tsquery from an already-sanitized search query.
 *
 * Each whitespace-separated token becomes its own `token:*` prefix term and the
 * terms are ANDed together. Appending `:*` to the whole query instead would
 * produce invalid tsquery syntax as soon as the query has more than one word
 * (`to_tsquery('english', 'furnace filter:*')` raises "syntax error in tsquery").
 *
 * Tokens are also stripped of tsquery operator characters. `sanitizeQuery` in
 * `searchNotes` already removes most of them, but the helper stays valid on its
 * own so it can never hand Postgres an unparseable query.
 *
 * @param {string} sanitizedQuery - Search query, whitespace separated
 * @returns {string} tsquery string, or "" when there are no usable tokens
 */
export function buildPrefixTsQuery(sanitizedQuery) {
  if (!sanitizedQuery) return "";
  return String(sanitizedQuery)
    .split(/\s+/)
    .map((token) => token.replace(/['"\\*#@&|!():<>]/g, ""))
    .filter((token) => token.length > 0)
    .map((token) => `${token}:*`)
    .join(" & ");
}

/**
 * Parse PostgreSQL statements with dollar-quote handling and proper execution ordering
 * @param {string} sql - Raw SQL content
 * @returns {string[]} Array of individual statements in proper execution order
 */
export function parsePostgreSQLStatements(sql) {
  // Remove single-line comments (but preserve content)
  const cleaned = sql.replace(/--.*$/gm, "");

  // Split by semicolons, but handle dollar-quoted strings properly
  const statements = [];
  let current = "";
  let inDollarQuote = false;
  let dollarTag = "";

  for (let i = 0; i < cleaned.length; i++) {
    const char = cleaned[i];
    const remaining = cleaned.substring(i);

    // Check for dollar quote start/end
    if (char === "$" && !inDollarQuote) {
      const match = remaining.match(/^\$([^$]*)\$/);
      if (match) {
        inDollarQuote = true;
        dollarTag = match[1];
        current += match[0];
        i += match[0].length - 1;
        continue;
      }
    } else if (char === "$" && inDollarQuote) {
      const expectedEnd = `$${dollarTag}$`;
      if (remaining.startsWith(expectedEnd)) {
        inDollarQuote = false;
        dollarTag = "";
        current += expectedEnd;
        i += expectedEnd.length - 1;
        continue;
      }
    }

    // If we hit a semicolon and we're not in a dollar quote
    if (char === ";" && !inDollarQuote) {
      current += char;
      const trimmed = current.trim();
      if (trimmed && trimmed.match(/^(DROP|CREATE|ALTER|GRANT|DELETE|UPDATE)/i)) {
        statements.push(trimmed);
      }
      current = "";
    } else {
      current += char;
    }
  }

  // Add final statement if exists
  const trimmed = current.trim();
  if (trimmed && trimmed.match(/^(DROP|CREATE|ALTER|GRANT|DELETE|UPDATE)/i)) {
    statements.push(trimmed);
  }

  // Clean up statements - remove extra whitespace and comments
  const cleanedStatements = statements
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0 && !stmt.startsWith("/*"))
    .filter((stmt) => !stmt.match(/^\s*\/\*/)); // Remove comment blocks

  // Categorize statements by type
  const drops = [];
  const extensions = [];
  const tables = [];
  const indexes = [];
  const triggers = [];
  const functions = [];
  const other = [];

  for (const stmt of cleanedStatements) {
    const upperStmt = stmt.toUpperCase().replace(/\s+/g, " ").trim();

    if (upperStmt.startsWith("DROP")) {
      drops.push(stmt);
    } else if (upperStmt.startsWith("CREATE EXTENSION")) {
      extensions.push(stmt);
    } else if (upperStmt.startsWith("CREATE TABLE")) {
      tables.push(stmt);
    } else if (
      upperStmt.startsWith("CREATE INDEX") || upperStmt.startsWith("CREATE UNIQUE INDEX")
    ) {
      indexes.push(stmt);
    } else if (upperStmt.startsWith("CREATE TRIGGER")) {
      triggers.push(stmt);
    } else if (
      upperStmt.includes("CREATE OR REPLACE FUNCTION") || upperStmt.includes("CREATE FUNCTION")
    ) {
      functions.push(stmt);
    } else {
      other.push(stmt);
    }
  }

  // Return in proper execution order
  return [
    ...drops, // Drop existing objects first
    ...extensions, // Create extensions
    ...tables, // Create tables
    ...functions, // Create functions
    ...indexes, // Create indexes (after tables exist)
    ...triggers, // Create triggers (after functions exist)
    ...other, // Everything else
  ];
}

/**
 * Database client with connection pooling
 */
/**
 * The FROM/WHERE half shared by the list and the count query, tag filters and
 * all.
 *
 * Pure and exported so a count can never drift from the filters of the list it
 * is reporting on: a total that quietly ignores a filter is worse than no
 * total at all.
 *
 * @param {number} userId - Authenticated user id
 * @param {Object} [options] - Filters (same shape as buildNotesListQuery)
 * @returns {{fromWhere: string, params: unknown[], nextIndex: number}}
 */
export function buildNotesFilter(userId, options = {}) {
  const { tags, excludeTags, search, pinned, archived, format } = options;

  let fromWhere = `
            FROM notes n
            WHERE n.user_id = $1
        `;
  if (archived) {
    fromWhere += ` AND n.is_archived = true`;
  } else {
    fromWhere += ` AND NOT n.is_archived`;
  }
  const params = [userId];
  let paramIndex = 2;

  if (search) {
    fromWhere += ` AND n.search_vector @@ plainto_tsquery('english', $${paramIndex})`;
    params.push(search);
    paramIndex++;
  }

  if (pinned !== undefined) {
    fromWhere += ` AND n.is_pinned = $${paramIndex}`;
    params.push(pinned);
    paramIndex++;
  }

  // Format is a column with a CHECK constraint, not a tag: filtering here cannot
  // drift from the truth the way a parallel tag would. An unknown value is not
  // interpolated and not honoured -- the API rejects it before it gets here.
  if (format === "markdown" || format === "groff") {
    fromWhere += ` AND n.format = $${paramIndex}`;
    params.push(format);
    paramIndex++;
  }

  const tagFilter = buildTagFilterClause({
    tagIds: tags || [],
    excludeTagIds: excludeTags || [],
    startIndex: paramIndex,
  });
  fromWhere += tagFilter.clause;
  params.push(...tagFilter.params);
  paramIndex = tagFilter.nextIndex;

  return { fromWhere, params, nextIndex: paramIndex };
}

/**
 * Build the notes-list query, tag filters and all.
 *
 * Pure, so the filtering - especially the tri-state tag selection, where a
 * wrong sign silently returns the opposite of what was asked for - is unit
 * testable without a database.
 *
 * @param {number} userId - Authenticated user id
 * @param {Object} [options] - Filters
 * @param {number} [options.limit] - Max rows
 * @param {number} [options.offset] - Pagination offset
 * @param {number[]} [options.tags] - Tags the note must carry
 * @param {number[]} [options.excludeTags] - Tags the note must not carry
 * @param {string} [options.search] - Full-text query
 * @param {boolean} [options.pinned] - Pinned filter
 * @param {boolean} [options.archived] - Show archived instead of active notes
 * @param {string} [options.format] - Only notes stored in this format ('markdown' or 'groff')
 * @returns {{query: string, params: unknown[]}}
 */
export function buildNotesListQuery(userId, options = {}) {
  const { limit = 20, offset = 0 } = options;
  const { fromWhere, params, nextIndex } = buildNotesFilter(userId, options);

  let query = `
            SELECT n.*,
                   ARRAY(
                       SELECT json_build_object('id', t.id, 'name', t.name, 'color', t.color)
                       FROM tags t
                       JOIN note_tags nt ON t.id = nt.tag_id
                       WHERE nt.note_id = n.id
                   ) as tags
            `;
  query += fromWhere;
  query += ` ORDER BY n.is_pinned DESC, n.updated_at DESC`;
  query += ` LIMIT $${nextIndex} OFFSET $${nextIndex + 1}`;
  params.push(limit, offset);

  return { query, params };
}

/**
 * Build the COUNT query for a page's filters: how many notes exist in total.
 *
 * The list endpoint pages at 20, so the client could only ever say how many it
 * had loaded ("20 Notes") - which reads as though the rest do not exist. No
 * ORDER BY and no LIMIT: this answers "how many", not "which page".
 *
 * @param {number} userId - Authenticated user id
 * @param {Object} [options] - Same filters as buildNotesListQuery
 * @returns {{query: string, params: unknown[]}}
 */
export function buildNotesCountQuery(userId, options = {}) {
  const { fromWhere, params } = buildNotesFilter(userId, options);
  const query = `SELECT COUNT(*)::int as total ` + fromWhere;
  return { query, params };
}

/**
 * Notes carrying at least one tag, for the drawer's "All Notes" row.
 *
 * Exported as SQL (rather than inlined in the client method) so a test can hold its
 * properties without a database: it must count NOTES, not (note, tag) links.
 */
export const TAGGED_NOTES_COUNT_SQL = `
            SELECT COUNT(DISTINCT n.id)::int AS tagged_notes
            FROM notes n
            JOIN note_tags nt ON nt.note_id = n.id
            WHERE n.user_id = $1 AND NOT n.is_archived`;

export class DatabaseClient {
  /**
   * @param {Object} config - Database configuration
   */
  constructor(config) {
    this.config = {
      user: config.user || Deno.env.get("DB_USER"),
      database: config.database || Deno.env.get("DB_NAME"),
      hostname: config.hostname || Deno.env.get("DB_HOST") || "localhost",
      port: config.port || parseInt(Deno.env.get("DB_PORT") || "5432"),
      password: config.password || Deno.env.get("DB_PASSWORD"),
    };

    // Use connection pool for better performance
    this.pool = new Pool(this.config, 3); // 3 concurrent connections
  }

  /**
   * Execute a query
   * @param {string} query - SQL query
   * @param {Array} params - Query parameters
   * @returns {Promise<Object>} Query result
   */
  async query(query, params = []) {
    const client = await this.pool.connect();
    try {
      const result = await client.queryObject(query, params);
      return result;
    } finally {
      client.release();
    }
  }

  /**
   * Execute multiple queries in a transaction
   * @param {Function} callback - Async function that receives a transaction client
   * @returns {Promise<any>} Transaction result
   */
  async transaction(callback) {
    const client = await this.pool.connect();
    try {
      await client.queryObject("BEGIN");
      const result = await callback({
        query: (sql, params) => client.queryObject(sql, params),
      });
      await client.queryObject("COMMIT");
      return result;
    } catch (error) {
      await client.queryObject("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  // User Operations

  /**
   * Create a new user
   * @param {Object} userData - User data
   * @returns {Promise<User>} Created user
   */
  async createUser(userData) {
    const { email, name, picture } = userData;
    const result = await this.query(
      `INSERT INTO users (email, name, picture)
             VALUES ($1, $2, $3)
             RETURNING *`,
      [email, name, picture],
    );
    return result.rows[0];
  }

  /**
   * Find user by email
   * @param {string} email
   * @returns {Promise<User|null>}
   */
  async findUserByEmail(email) {
    const result = await this.query(
      `SELECT * FROM users WHERE email = $1`,
      [email],
    );
    return result.rows[0] || null;
  }

  /**
   * Update user's last login
   * @param {number} userId
   * @returns {Promise<void>}
   */
  async updateLastLogin(userId) {
    await this.query(
      `UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = $1`,
      [userId],
    );
  }

  // Note Operations

  /**
   * Create a new note
   * @param {Object} noteData
   * @returns {Promise<Note>}
   */
  async createNote({ userId, title, content, tags = [], format }) {
    // A groff note's projection is derived before the insert, so the row and the
    // copy the app reads are written by the same statement: a note is never
    // briefly format-less or projection-less.
    const noteFormat = normalizeNoteFormat(format);
    const derived = derivedNoteFields({ format: noteFormat, content });
    logProjectionWarnings(derived.warnings);

    return await this.transaction(async (tx) => {
      // Create note
      const noteResult = await tx.query(
        `INSERT INTO notes
           (user_id, title, content, content_plain, format, content_markdown, projection_version)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING *`,
        [
          userId,
          derived.title ?? title,
          content,
          this.stripMarkdown(derived.plainSource),
          noteFormat,
          derived.content_markdown,
          derived.projection_version,
        ],
      );
      const note = noteResult.rows[0];

      // Add tags if provided (expecting tag IDs, validated for ownership)
      if (tags.length > 0) {
        for (const tagId of tags) {
          await tx.query(
            `INSERT INTO note_tags (note_id, tag_id)
             SELECT $1, id FROM tags
             WHERE id = $2 AND user_id = $3
             ON CONFLICT DO NOTHING`,
            [note.id, tagId, userId],
          );
        }
      }

      // Get the full tag objects for the note
      const tagResult = await tx.query(
        `SELECT t.id, t.name, t.color
                 FROM tags t
                 JOIN note_tags nt ON t.id = nt.tag_id
                 WHERE nt.note_id = $1`,
        [note.id],
      );
      const fullTags = tagResult.rows;

      return { ...note, tags: fullTags };
    });
  }

  /**
   * Update a note
   * @param {number} noteId
   * @param {Object} updates
   * @returns {Promise<Note>}
   */
  async updateNote(noteId, updates, userId) {
    const { title, content, tags, is_pinned, is_archived, format } = updates;

    return await this.transaction(async (tx) => {
      // The derived fields follow the source, so a body edit re-derives them --
      // and so does a change of format, which can leave the body alone and still
      // change what the note means. When a body is saved without a format, the
      // STORED format is the truth: a caller is never trusted to say what a note
      // is, only what it should become.
      let noteFormat = null;
      let derived = null;
      if (content !== undefined || format !== undefined) {
        const current = await tx.query(
          `SELECT format, content FROM notes WHERE id = $1`,
          [noteId],
        );
        const stored = current.rows[0] ?? {};
        noteFormat = format !== undefined
          ? normalizeNoteFormat(format)
          : normalizeNoteFormat(stored.format);
        derived = derivedNoteFields({
          format: noteFormat,
          content: content !== undefined ? content : stored.content,
        });
        logProjectionWarnings(derived.warnings, noteId);
      }

      // Build dynamic update query
      const updateFields = [];
      const params = [];
      let paramIndex = 1;

      if (title !== undefined) {
        updateFields.push(`title = $${paramIndex++}`);
        params.push(title);
      }
      if (content !== undefined) {
        updateFields.push(`content = $${paramIndex++}`);
        params.push(content);
      }
      if (derived) {
        // The document's own title wins when the caller did not set one: an
        // edited .RECIPE has to move the title with it, since search weights the
        // title above the body and the two disagreeing is worse than either.
        if (title === undefined && derived.title !== null) {
          updateFields.push(`title = $${paramIndex++}`);
          params.push(derived.title);
        }
        updateFields.push(`format = $${paramIndex++}`);
        params.push(noteFormat);
        updateFields.push(`content_plain = $${paramIndex++}`);
        params.push(this.stripMarkdown(derived.plainSource));
        updateFields.push(`content_markdown = $${paramIndex++}`);
        params.push(derived.content_markdown);
        updateFields.push(`projection_version = $${paramIndex++}`);
        params.push(derived.projection_version);
      }
      if (is_pinned !== undefined) {
        updateFields.push(`is_pinned = $${paramIndex++}`);
        params.push(is_pinned);
      }
      if (is_archived !== undefined) {
        updateFields.push(`is_archived = $${paramIndex++}`);
        params.push(is_archived);
      }

      let note;
      if (updateFields.length > 0) {
        params.push(noteId);
        const result = await tx.query(
          `UPDATE notes SET ${updateFields.join(", ")} WHERE id = $${paramIndex} RETURNING *`,
          params,
        );
        note = result.rows[0];
      } else {
        // No fields to update, just get the note
        const result = await tx.query(`SELECT * FROM notes WHERE id = $1`, [noteId]);
        note = result.rows[0];
      }

      // Update tags if provided
      if (tags !== undefined) {
        // Remove existing tags
        await tx.query(`DELETE FROM note_tags WHERE note_id = $1`, [noteId]);

        // Add new tags by ID (validated for ownership)
        if (tags.length > 0) {
          for (const tagId of tags) {
            await tx.query(
              `INSERT INTO note_tags (note_id, tag_id)
               SELECT $1, id FROM tags
               WHERE id = $2 AND user_id = $3
               ON CONFLICT DO NOTHING`,
              [noteId, tagId, userId],
            );
          }
        }
      }

      // Get the full tag objects for the updated note
      const tagResult = await tx.query(
        `SELECT t.id, t.name, t.color
                 FROM tags t
                 JOIN note_tags nt ON t.id = nt.tag_id
                 WHERE nt.note_id = $1`,
        [noteId],
      );
      const fullTags = tagResult.rows;

      return { ...note, tags: fullTags };
    });
  }

  /**
   * Get notes for a user
   * @param {number} userId
   * @param {Object} options
   * @returns {Promise<Note[]>}
   */
  async getNotes(userId, options = {}) {
    const { query, params } = buildNotesListQuery(userId, options);
    const result = await this.query(query, params);
    return result.rows;
  }

  /**
   * Count the notes matching the same filters as getNotes.
   *
   * Used for the "20 of 65" line in the header: the list is paged, the total
   * is not.
   *
   * @param {number} userId - Authenticated user id
   * @param {Object} [options] - Same filters as getNotes
   * @returns {Promise<number>}
   */
  async countNotes(userId, options = {}) {
    const { query, params } = buildNotesCountQuery(userId, options);
    const result = await this.query(query, params);
    return result.rows[0]?.total ?? 0;
  }

  /**
   * Delete a note
   * @param {number} noteId
   * @param {number} userId
   * @returns {Promise<boolean>}
   */
  async deleteNote(noteId, userId) {
    const result = await this.query(
      `DELETE FROM notes WHERE id = $1 AND user_id = $2`,
      [noteId, userId],
    );
    return result.rowCount > 0;
  }

  /**
   * Search notes with full-text search
   *
   * Hybrid matching: every bare token must match the note's title/content OR
   * one of its tag names. `tagIds` holds strict '#tag' filters, which are
   * ANDed with each other and with the token matching.
   *
   * @param {number} userId
   * @param {string} query - Bare search tokens (no '#tag' filters)
   * @param {number} limit
   * @param {number[]} [tagIds] - Tag ids every result must carry
   * @returns {Promise<Note[]>}
   */
  async searchNotes(userId, query, limit = 20, tagIds = []) {
    // Sanitize query for PostgreSQL full-text search
    // Remove special characters that break tsquery and normalize spaces
    const sanitizedQuery = query
      .replace(/[#@&|!():<>]/g, " ") // Replace special chars with spaces
      .replace(/\s+/g, " ") // Collapse multiple spaces to single space
      .trim(); // Remove leading/trailing spaces

    // Per-token prefix tsquery - a multi-word query cannot just get ':*' appended
    const prefixQuery = buildPrefixTsQuery(sanitizedQuery);

    // Bare tokens for the per-token ILIKE checks; metacharacters are escaped
    // so a literal '%' or '_' in a query cannot turn into a wildcard
    const tokens = sanitizedQuery
      .split(" ")
      .filter((token) => token.length > 0)
      .map((token) => token.replace(/[%_\\]/g, "\\$&"));

    const filterTagIds = tagIds || [];

    const result = await this.query(
      `WITH fts_results AS (
                -- Full-text search results (higher rank)
                SELECT
                    n.id,
                    n.title,
                    n.content,
                    ts_rank(n.search_vector, plainto_tsquery('english', $2)) as rank,
                    n.created_at,
                    n.updated_at
                FROM notes n
                WHERE n.user_id = $1
                    AND n.search_vector @@ plainto_tsquery('english', $2)
                    AND NOT n.is_archived
            ),
            partial_results AS (
                -- Partial text search results (lower rank)
                SELECT
                    n.id,
                    n.title,
                    n.content,
                    0.1 as rank,
                    n.created_at,
                    n.updated_at
                FROM notes n
                WHERE n.user_id = $1
                    AND (
                        -- Every bare token must match the text or a tag name
                        (
                            SELECT count(*) FROM unnest($4::text[]) tok
                            WHERE n.title ILIKE '%' || tok || '%'
                               OR n.content ILIKE '%' || tok || '%'
                               OR EXISTS (
                                      SELECT 1
                                      FROM note_tags nt2
                                      JOIN tags t2 ON t2.id = nt2.tag_id
                                      WHERE nt2.note_id = n.id
                                        AND t2.name ILIKE '%' || tok || '%'
                                  )
                        ) = cardinality($4::text[])
                        OR ($5 != '' AND n.search_vector @@ to_tsquery('english', $5))  -- Stem matching with prefix
                    )
                    AND NOT n.is_archived
                    AND n.id NOT IN (SELECT id FROM fts_results)
            ),
            all_results AS (
                SELECT * FROM fts_results
                UNION ALL
                SELECT * FROM partial_results
            )
            SELECT
                ar.*,
                ARRAY(
                    SELECT json_build_object('id', t.id, 'name', t.name, 'color', t.color)
                    FROM tags t
                    JOIN note_tags nt ON t.id = nt.tag_id
                    WHERE nt.note_id = ar.id
                ) as tags
            FROM all_results ar
            WHERE cardinality($6::int[]) = 0
               OR ar.id IN (
                      SELECT nt.note_id
                      FROM note_tags nt
                      WHERE nt.tag_id = ANY($6::int[])
                      GROUP BY nt.note_id
                      HAVING COUNT(DISTINCT nt.tag_id) = cardinality($6::int[])
                  )
            ORDER BY ar.rank DESC, ar.updated_at DESC
            LIMIT $3`,
      [userId, sanitizedQuery, limit, tokens, prefixQuery, filterTagIds],
    );
    return result.rows;
  }

  // Tag Operations

  /**
   * Create a tag
   * @param {number} userId
   * @param {string} name
   * @param {string} color
   * @returns {Promise<Tag>}
   */
  async createTag(userId, name, color = "#667eea") {
    const result = await this.query(
      `INSERT INTO tags (user_id, name, color)
             VALUES ($1, $2, $3)
             RETURNING *`,
      [userId, name, color],
    );
    return result.rows[0];
  }

  /**
   * Get all tags for a user
   * @param {number} userId
   * @returns {Promise<Tag[]>}
   */
  async getUserTags(userId) {
    const result = await this.query(
      `SELECT t.*, COUNT(nt.note_id) FILTER (WHERE NOT n.is_archived)::int as note_count
             FROM tags t
             LEFT JOIN note_tags nt ON t.id = nt.tag_id
             LEFT JOIN notes n ON n.id = nt.note_id
             WHERE t.user_id = $1
             GROUP BY t.id
             ORDER BY t.name`,
      [userId],
    );
    return result.rows;
  }

  /**
   * How many notes carry at least one tag.
   *
   * The drawer's "All Notes" row showed this number by summing each tag's note_count,
   * which counts (note, tag) LINKS: on production (2026-10-10) that read 74 while 63
   * notes had at least one tag, because 11 notes carry a second tag. The error is not a
   * constant offset - in the small local fixture the same sum reads 27 against 16 - so it
   * cannot be corrected on the client, and the client holds one page of notes anyway.
   *
   * COUNT(DISTINCT n.id) through note_tags is the definition: a note with three tags is
   * one note here and three links there. Archived notes are excluded, matching both the
   * list it describes and the per-tag note_count it used to be confused with.
   *
   * @param {number} userId - Authenticated user id
   * @returns {Promise<number>}
   */
  async countTaggedNotes(userId) {
    const result = await this.query(TAGGED_NOTES_COUNT_SQL, [userId]);
    return result.rows[0]?.tagged_notes ?? 0;
  }

  /**
   * The tags attached to a note.
   * @param {number} noteId
   * @returns {Promise<Array<{id: number, name: string, color: string}>>}
   */
  async getNoteTags(noteId) {
    const result = await this.query(
      `SELECT t.id, t.name, t.color
             FROM tags t
             JOIN note_tags nt ON t.id = nt.tag_id
             WHERE nt.note_id = $1
             ORDER BY t.name`,
      [noteId],
    );
    return result.rows;
  }

  /**
   * The subset of `tagIds` this user actually owns.
   *
   * Callers compare it with what was requested so a would-be silent skip (or a
   * raw foreign-key error) becomes a 400 naming the offending id instead.
   * @param {number} userId
   * @param {number[]} tagIds
   * @returns {Promise<number[]>}
   */
  async getOwnedTagIds(userId, tagIds) {
    if (tagIds.length === 0) return [];
    const result = await this.query(
      `SELECT id FROM tags WHERE user_id = $1 AND id = ANY($2::int[])`,
      [userId, tagIds],
    );
    return result.rows.map((row) => row.id);
  }

  /**
   * Attach one tag to one note. Idempotent: attaching it twice changes nothing.
   * @param {number} noteId
   * @param {number} tagId
   * @param {number} userId - ownership guard; another user's tag inserts nothing
   * @returns {Promise<boolean>} True when the link exists (was or already was)
   */
  async addNoteTag(noteId, tagId, userId) {
    const inserted = await this.query(
      `INSERT INTO note_tags (note_id, tag_id)
             SELECT $1, id FROM tags WHERE id = $2 AND user_id = $3
             ON CONFLICT DO NOTHING
             RETURNING tag_id`,
      [noteId, tagId, userId],
    );
    if (inserted.rows.length > 0) return true;

    // Nothing inserted: either the link was already there (fine), or the tag is
    // not this user's. Distinguish so the caller can keep the ownership guard
    // honest without turning a repeat call into an error.
    const existing = await this.query(
      `SELECT 1 FROM note_tags nt
             JOIN tags t ON t.id = nt.tag_id
             WHERE nt.note_id = $1 AND nt.tag_id = $2 AND t.user_id = $3`,
      [noteId, tagId, userId],
    );
    return existing.rows.length > 0;
  }

  /**
   * Detach one tag from one note. Idempotent: removing a link that is not there
   * is a no-op, which the caller reports as success.
   * @param {number} noteId
   * @param {number} tagId
   * @returns {Promise<void>}
   */
  async removeNoteTag(noteId, tagId) {
    await this.query(
      `DELETE FROM note_tags WHERE note_id = $1 AND tag_id = $2`,
      [noteId, tagId],
    );
  }

  // Version History

  /**
   * Get version history for a note
   * @param {number} noteId
   * @returns {Promise<Array>}
   */
  async getNoteVersions(noteId) {
    const result = await this.query(
      `SELECT nv.*, u.name as created_by_name
             FROM note_versions nv
             LEFT JOIN users u ON nv.created_by = u.id
             WHERE nv.note_id = $1
             ORDER BY nv.version_number DESC`,
      [noteId],
    );
    return result.rows;
  }

  /**
   * Restore a note version
   * @param {number} noteId
   * @param {number} versionId
   * @returns {Promise<Note>}
   */
  async restoreNoteVersion(noteId, versionId) {
    return await this.transaction(async (tx) => {
      // Get the version
      const versionResult = await tx.query(
        `SELECT * FROM note_versions WHERE id = $1 AND note_id = $2`,
        [versionId, noteId],
      );
      const version = versionResult.rows[0];

      if (!version) {
        throw new Error("Version not found");
      }

      // A restore is a body change, so the derived fields are re-derived from
      // the restored text: it must not be read through the projection of the
      // text it replaced.
      const current = await tx.query(`SELECT format FROM notes WHERE id = $1`, [noteId]);
      const derived = derivedNoteFields({
        format: current.rows[0]?.format,
        content: version.content,
      });
      logProjectionWarnings(derived.warnings, noteId);

      // Update the note with version content
      const noteResult = await tx.query(
        `UPDATE notes
                 SET title = $1, content = $2, content_plain = $3,
                     content_markdown = $4, projection_version = $5
                 WHERE id = $6
                 RETURNING *`,
        [
          derived.title ?? version.title,
          version.content,
          this.stripMarkdown(derived.plainSource),
          derived.content_markdown,
          derived.projection_version,
          noteId,
        ],
      );
      const note = noteResult.rows[0];

      // Get the full tag objects for the restored note
      const tagResult = await tx.query(
        `SELECT t.id, t.name, t.color
                 FROM tags t
                 JOIN note_tags nt ON t.id = nt.tag_id
                 WHERE nt.note_id = $1`,
        [noteId],
      );

      return { ...note, tags: tagResult.rows };
    });
  }

  /**
   * Prune old note versions, keeping only the newest ones per note
   * @param {number} [keepCount=50] - Versions to keep per note
   * @returns {Promise<number>} Number of version rows deleted
   */
  async pruneNoteVersions(keepCount = 50) {
    const result = await this.query(
      `DELETE FROM note_versions
             WHERE id IN (
                 SELECT id FROM (
                     SELECT id,
                            ROW_NUMBER() OVER (
                                PARTITION BY note_id
                                ORDER BY created_at DESC, id DESC
                            ) AS rn
                     FROM note_versions
                 ) ranked
                 WHERE ranked.rn > $1
             )`,
      [keepCount],
    );
    return result.rowCount ?? 0;
  }

  /**
   * Initialize database schema
   * @param {string} schemaPath - Path to schema.sql file
   * @returns {Promise<void>}
   */
  async initializeSchema(schemaPath) {
    const schema = await Deno.readTextFile(schemaPath);
    const statements = this.parsePostgreSQLStatements(schema);

    for (const statement of statements) {
      if (statement.trim()) {
        try {
          await this.query(statement);
        } catch (error) {
          console.error(`Error executing: ${statement.substring(0, 100)}...`);
          throw error;
        }
      }
    }
  }

  /**
   * Parse PostgreSQL statements - delegates to standalone function
   * @private
   */
  parsePostgreSQLStatements(sql) {
    return parsePostgreSQLStatements(sql);
  }

  // Helper Methods

  /**
   * Add tags to a note (internal helper)
   * @private
   */
  async addTagsToNote(tx, noteId, userId, tagNames) {
    for (const tagName of tagNames) {
      // Create tag if it doesn't exist
      const tagResult = await tx.query(
        `INSERT INTO tags (user_id, name)
                 VALUES ($1, $2)
                 ON CONFLICT (user_id, name) DO UPDATE SET name = $2
                 RETURNING id`,
        [userId, tagName],
      );
      const tagId = tagResult.rows[0].id;

      // Link tag to note
      await tx.query(
        `INSERT INTO note_tags (note_id, tag_id)
                 VALUES ($1, $2)
                 ON CONFLICT DO NOTHING`,
        [noteId, tagId],
      );
    }
  }

  /**
   * Strip markdown - delegates to standalone function
   * @private
   */
  stripMarkdown(markdown) {
    return stripMarkdown(markdown);
  }

  /**
   * Close all connections
   */
  async close() {
    await this.pool.end();
  }
}

/**
 * Create a database client from environment variables
 * @returns {DatabaseClient}
 */
export function createDatabaseClient() {
  return new DatabaseClient({
    user: Deno.env.get("DB_USER"),
    database: Deno.env.get("DB_NAME"),
    hostname: Deno.env.get("DB_HOST") || "localhost",
    port: parseInt(Deno.env.get("DB_PORT") || "5432"),
    password: Deno.env.get("DB_PASSWORD"),
  });
}
