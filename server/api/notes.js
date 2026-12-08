/**
 * Notes API Routes
 * Handles CRUD operations for notes
 */

import { Router } from "https://deno.land/x/oak@v12.6.1/mod.ts";
import { broadcastToUser } from "../services/ws-connections.js";
import { queueNoteEmbedding } from "./semantic.js";
import { parseTagFilterParams } from "./tag-filter.js";
import { normalizeNoteFields } from "./note-fields.js";
import { findUnknownTagIds, parseTagIds } from "./tag-input.js";

/**
 * Extract image filenames from note content
 */
function extractImageFilenames(content) {
  if (!content) return new Set();
  const pattern = /\/api\/images\/([a-f0-9-]+\.\w+)/g;
  const filenames = new Set();
  let match;
  while ((match = pattern.exec(content)) !== null) {
    filenames.add(match[1]);
  }
  return filenames;
}

/**
 * Delete orphaned images that are no longer referenced in any note
 */
async function cleanupOrphanedImages(db, userId, removedFilenames) {
  for (const filename of removedFilenames) {
    try {
      // Check if the image is referenced in any note by this user
      const refCheck = await db.query(
        `SELECT COUNT(*)::int as count FROM notes
         WHERE user_id = $1 AND NOT is_archived
         AND position($2 in content) > 0`,
        [userId, filename],
      );

      if (refCheck.rows[0].count === 0) {
        // Delete from database
        await db.query(
          `DELETE FROM images WHERE user_id = $1 AND filename = $2`,
          [userId, filename],
        );

        // Delete from disk
        try {
          await Deno.remove(`./uploads/user-${userId}/${filename}`);
        } catch (err) {
          if (!(err instanceof Deno.errors.NotFound)) {
            console.error("Failed to delete image file:", err);
          }
        }
      }
    } catch (error) {
      console.error(`Failed to cleanup image ${filename}:`, error);
    }
  }
}

export function createNotesRouter() {
  const router = new Router();

  // GET /api/notes - Get all notes for the authenticated user
  router.get("/", async (ctx) => {
    const { user, db } = ctx.state;

    // Properly extract parameters from URLSearchParams
    const limit = ctx.request.url.searchParams.get("limit") || 20;
    const offset = ctx.request.url.searchParams.get("offset") || 0;
    const search = ctx.request.url.searchParams.get("search");
    const pinned = ctx.request.url.searchParams.get("pinned");
    const archived = ctx.request.url.searchParams.get("archived");
    const format = ctx.request.url.searchParams.get("format");

    // Tri-state tag filtering: `tags` are the tags a note must carry,
    // `exclude_tags` the ones it must not.
    const { tagIds, excludeTagIds, invalid } = parseTagFilterParams({
      tags: ctx.request.url.searchParams.get("tags"),
      excludeTags: ctx.request.url.searchParams.get("exclude_tags"),
    });

    // A filter that cannot be read is a malformed request. Answering it with
    // an unfiltered list would quietly show exactly the notes the user asked
    // to hide, so it is a 400 instead.
    if (invalid) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Invalid tags parameter",
      };
      return;
    }

    // Same rule as tags: a filter that cannot be read is a malformed request.
    // Answering it with an unfiltered list would quietly show the notes that were
    // asked to be hidden -- and `format=grff` would look like it had worked.
    if (format !== null && format !== "markdown" && format !== "groff") {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Invalid format parameter",
      };
      return;
    }

    try {
      const options = {
        limit: Math.min(parseInt(limit) || 20, 100),
        offset: Math.max(parseInt(offset) || 0, 0),
      };

      if (tagIds.length > 0) {
        options.tags = tagIds;
      }

      if (excludeTagIds.length > 0) {
        options.excludeTags = excludeTagIds;
      }

      if (search) {
        options.search = search;
      }

      if (pinned === "true" || pinned === "false") {
        options.pinned = pinned === "true";
      }

      if (format) {
        options.format = format;
      }

      if (archived === "true") {
        options.archived = true;
      }

      const notes = await db.getNotes(user.id, options);

      // The total behind the page: without it the header can only say how many
      // it happened to load, which reads as though nothing else exists.
      const total = await db.countNotes(user.id, options);

      ctx.response.body = {
        success: true,
        data: { notes },
        meta: {
          limit: options.limit,
          offset: options.offset,
          hasMore: notes.length === options.limit,
          total,
          // So the client can see which tag filters really reached the query
          tags: tagIds,
          excludeTags: excludeTagIds,
          tagsApplied: tagIds.length > 0,
          excludeTagsApplied: excludeTagIds.length > 0,
          format: options.format ?? null,
        },
      };
    } catch (error) {
      console.error("Error fetching notes:", error);
      ctx.response.status = 500;
      ctx.response.body = {
        success: false,
        error: "Failed to fetch notes",
      };
    }
  });

  // GET /api/notes/:id - Get a specific note
  router.get("/:id", async (ctx) => {
    const { user, db } = ctx.state;
    const noteId = parseInt(ctx.params.id);

    if (!noteId) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Invalid note ID",
      };
      return;
    }

    try {
      const result = await db.query(
        `SELECT n.*,
                        ARRAY(
                            SELECT json_build_object('id', t.id, 'name', t.name, 'color', t.color)
                            FROM tags t
                            JOIN note_tags nt ON t.id = nt.tag_id
                            WHERE nt.note_id = n.id
                        ) as tags
                 FROM notes n
                 WHERE n.id = $1 AND n.user_id = $2`,
        [noteId, user.id],
      );

      if (result.rows.length === 0) {
        ctx.response.status = 404;
        ctx.response.body = {
          success: false,
          error: "Note not found",
        };
        return;
      }

      ctx.response.body = {
        success: true,
        data: result.rows[0],
      };
    } catch (error) {
      console.error("Error fetching note:", error);
      ctx.response.status = 500;
      ctx.response.body = {
        success: false,
        error: "Failed to fetch note",
      };
    }
  });

  // POST /api/notes - Create a new note
  router.post("/", async (ctx) => {
    const { user, db } = ctx.state;

    if (!ctx.request.hasBody) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Request body is required",
      };
      return;
    }

    try {
      const body = await ctx.request.body({ type: "json" }).value;
      const { title, content, tags = [], format } = body;

      // Both fields must be present, but may be empty: a note created from the
      // "new note" button starts blank so the editor shows its placeholders
      // rather than boilerplate the user has to delete.
      if (typeof title !== "string" || typeof content !== "string") {
        ctx.response.status = 400;
        ctx.response.body = {
          success: false,
          error: "Title and content are required",
        };
        return;
      }

      if (title.length > 500) {
        ctx.response.status = 400;
        ctx.response.body = {
          success: false,
          error: "Title must be 500 characters or less",
        };
        return;
      }

      if (content.length > 1_000_000) {
        ctx.response.status = 400;
        ctx.response.body = {
          success: false,
          error: "Content must be 1MB or less",
        };
        return;
      }

      // Tag ids are validated BEFORE anything is written: a bad id is a 400
      // naming it, not a 500 from the foreign key, and never a silently
      // untagged note.
      const tagCheck = parseTagIds(tags);
      if (!tagCheck.ok) {
        ctx.response.status = 400;
        ctx.response.body = { success: false, error: tagCheck.error };
        return;
      }
      const tagIds = tagCheck.ids ?? [];
      if (tagIds.length > 0) {
        const unknown = findUnknownTagIds(
          tagIds,
          await db.getOwnedTagIds(user.id, tagIds),
        );
        if (unknown.length > 0) {
          ctx.response.status = 400;
          ctx.response.body = {
            success: false,
            error: `unknown tag id ${unknown[0]}`,
          };
          return;
        }
      }

      const fields = normalizeNoteFields({ title, content, format });

      const note = await db.createNote({
        userId: user.id,
        title: fields.title,
        content: fields.content,
        format: fields.format,
        tags: tagIds,
      });

      // Keep semantic search fresh - never blocks or fails the write
      queueNoteEmbedding(db, {
        noteId: note.id,
        userId: user.id,
        title: note.title,
        content: note.content_plain ?? note.content,
      });

      ctx.response.status = 201;
      ctx.response.body = {
        success: true,
        data: note,
      };
    } catch (error) {
      console.error("Error creating note:", error);
      ctx.response.status = 500;
      ctx.response.body = {
        success: false,
        error: "Failed to create note",
      };
    }
  });

  // PUT /api/notes/:id - Update a note
  router.put("/:id", async (ctx) => {
    const { user, db } = ctx.state;
    const noteId = parseInt(ctx.params.id);

    if (!noteId) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Invalid note ID",
      };
      return;
    }

    if (!ctx.request.hasBody) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Request body is required",
      };
      return;
    }

    try {
      const body = await ctx.request.body({ type: "json" }).value;
      const { title, content, tags, is_pinned, is_archived, updated_at, format } = body;

      // Verify note exists and belongs to user, fetch old content for image cleanup
      const existingNote = await db.query(
        `SELECT id, content, updated_at FROM notes WHERE id = $1 AND user_id = $2`,
        [noteId, user.id],
      );

      if (existingNote.rows.length === 0) {
        ctx.response.status = 404;
        ctx.response.body = {
          success: false,
          error: "Note not found",
        };
        return;
      }

      // Optimistic locking: reject if the note was modified since the client's version
      if (updated_at) {
        const clientTime = new Date(updated_at).getTime();
        const serverTime = new Date(existingNote.rows[0].updated_at).getTime();
        if (serverTime > clientTime) {
          ctx.response.status = 409;
          ctx.response.body = {
            success: false,
            error: "Note was modified by another session",
            serverUpdatedAt: existingNote.rows[0].updated_at,
          };
          return;
        }
      }

      const oldContent = existingNote.rows[0].content;

      const updates = {};
      const fields = normalizeNoteFields({ title, content, format });
      if (fields.title !== undefined) updates.title = fields.title;
      if (fields.content !== undefined) updates.content = fields.content;
      // A format change on its own is a real update: it re-derives the note's
      // projection without altering a character of the source.
      if (fields.format !== undefined) updates.format = fields.format;
      // Tags are no longer accepted here at all. A note save carrying a whole
      // tag list is a read-modify-write - a client holding a list it read a
      // minute ago silently drops tags another device just added - so the field
      // is refused rather than interpreted. Tag changes are operations against
      // their own endpoints; the error says so, because a caller that gets a
      // 400 should not have to read the source to find out where to go.
      if (tags !== undefined) {
        ctx.response.status = 400;
        ctx.response.body = {
          success: false,
          error: "tags is not accepted here - use PUT or DELETE /api/notes/:id/tags/:tagId",
        };
        return;
      }
      if (is_pinned !== undefined) updates.is_pinned = Boolean(is_pinned);
      if (is_archived !== undefined) updates.is_archived = Boolean(is_archived);

      if (Object.keys(updates).length === 0) {
        ctx.response.status = 400;
        ctx.response.body = {
          success: false,
          error: "At least one field must be provided for update",
        };
        return;
      }

      const note = await db.updateNote(noteId, updates, user.id);

      // Re-embed only when the text actually changed - a pin or archive toggle
      // leaves the vector valid. Fire-and-forget, as on create.
      if (title !== undefined || content !== undefined) {
        queueNoteEmbedding(db, {
          noteId: note.id,
          userId: user.id,
          title: note.title,
          content: note.content_plain ?? note.content,
        });
      }

      // Clean up images that were removed from the content
      if (content !== undefined) {
        const oldImages = extractImageFilenames(oldContent);
        const newImages = extractImageFilenames(updates.content);
        const removed = [...oldImages].filter((f) => !newImages.has(f));
        if (removed.length > 0) {
          // Run cleanup in background — don't block the response
          cleanupOrphanedImages(db, user.id, removed);
        }
      }

      // Broadcast update to user's other tabs/devices
      broadcastToUser(user.id, {
        type: "note-updated",
        noteId,
        updatedAt: note.updated_at,
      });

      ctx.response.body = {
        success: true,
        data: note,
      };
    } catch (error) {
      console.error("Error updating note:", error);
      ctx.response.status = 500;
      ctx.response.body = {
        success: false,
        error: "Failed to update note",
      };
    }
  });

  // PUT /api/notes/:id/tags/:tagId - Attach one tag (idempotent)
  //
  // One tag per request, by design: the UI adds a tag per tap, and this
  // operation ASSERTS the tag exists, so an unknown id - or another user's - is
  // a 400 rather than a silent no-op. Attaching a tag that is already attached
  // is success: retrying on a flaky connection is safe.
  router.put("/:id/tags/:tagId", async (ctx) => {
    const { user, db } = ctx.state;
    const noteId = parseInt(ctx.params.id);
    const tagId = parseInt(ctx.params.tagId);

    if (!noteId || !tagId) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Invalid note or tag ID",
      };
      return;
    }

    try {
      const existing = await db.query(
        `SELECT id, updated_at FROM notes WHERE id = $1 AND user_id = $2`,
        [noteId, user.id],
      );
      if (existing.rows.length === 0) {
        ctx.response.status = 404;
        ctx.response.body = { success: false, error: "Note not found" };
        return;
      }

      const owned = await db.getOwnedTagIds(user.id, [tagId]);
      if (owned.length === 0) {
        ctx.response.status = 400;
        ctx.response.body = {
          success: false,
          error: `unknown tag id ${tagId}`,
        };
        return;
      }

      await db.addNoteTag(noteId, tagId, user.id);

      // Return the note's full tag list so the client re-renders from the
      // server's answer rather than guessing. Tag edits deliberately do NOT
      // touch notes.updated_at: a tag tap must not look like a content edit to
      // an open editor's optimistic lock.
      const tags = await db.getNoteTags(noteId);
      broadcastToUser(user.id, {
        type: "note-updated",
        noteId,
        updatedAt: existing.rows[0].updated_at,
      });

      ctx.response.body = { success: true, data: { id: noteId, tags } };
    } catch (error) {
      console.error("Error attaching tag:", error);
      ctx.response.status = 500;
      ctx.response.body = { success: false, error: "Failed to attach tag" };
    }
  });

  // DELETE /api/notes/:id/tags/:tagId - Detach one tag (idempotent)
  //
  // No request body: RFC 9110 9.3.5 gives content in a DELETE no generally
  // defined semantics (intermediaries may reject it), so the id travels in the
  // path. Detaching something that is not attached - an unknown tag, another
  // user's tag, a link that does not exist - is a no-op reported as success,
  // which also keeps this from being an oracle for other users' tag ids.
  router.delete("/:id/tags/:tagId", async (ctx) => {
    const { user, db } = ctx.state;
    const noteId = parseInt(ctx.params.id);
    const tagId = parseInt(ctx.params.tagId);

    if (!noteId || !tagId) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Invalid note or tag ID",
      };
      return;
    }

    try {
      const existing = await db.query(
        `SELECT id, updated_at FROM notes WHERE id = $1 AND user_id = $2`,
        [noteId, user.id],
      );
      if (existing.rows.length === 0) {
        ctx.response.status = 404;
        ctx.response.body = { success: false, error: "Note not found" };
        return;
      }

      await db.removeNoteTag(noteId, tagId);

      const tags = await db.getNoteTags(noteId);
      broadcastToUser(user.id, {
        type: "note-updated",
        noteId,
        updatedAt: existing.rows[0].updated_at,
      });

      ctx.response.body = { success: true, data: { id: noteId, tags } };
    } catch (error) {
      console.error("Error detaching tag:", error);
      ctx.response.status = 500;
      ctx.response.body = { success: false, error: "Failed to detach tag" };
    }
  });

  // DELETE /api/notes/:id - Delete a note (soft delete by archiving)
  router.delete("/:id", async (ctx) => {
    const { user, db } = ctx.state;
    const noteId = parseInt(ctx.params.id);

    if (!noteId) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Invalid note ID",
      };
      return;
    }

    try {
      const result = await db.query(
        `UPDATE notes SET is_archived = true
                 WHERE id = $1 AND user_id = $2 AND NOT is_archived
                 RETURNING id, content`,
        [noteId, user.id],
      );

      if (result.rows.length === 0) {
        ctx.response.status = 404;
        ctx.response.body = {
          success: false,
          error: "Note not found",
        };
        return;
      }

      // Clean up images from the archived note
      const archivedContent = result.rows[0].content;
      const images = extractImageFilenames(archivedContent);
      if (images.size > 0) {
        cleanupOrphanedImages(db, user.id, [...images]);
      }

      // 204 carries no body - setting one makes Oak throw when it builds the
      // DOM response, which kills the process instead of answering the request.
      ctx.response.status = 204;
    } catch (error) {
      console.error("Error deleting note:", error);
      ctx.response.status = 500;
      ctx.response.body = {
        success: false,
        error: "Failed to delete note",
      };
    }
  });

  // GET /api/notes/:id/versions - Get version history for a note
  router.get("/:id/versions", async (ctx) => {
    const { user, db } = ctx.state;
    const noteId = parseInt(ctx.params.id);

    if (!noteId) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Invalid note ID",
      };
      return;
    }

    try {
      // Verify note belongs to user
      const noteCheck = await db.query(
        `SELECT id FROM notes WHERE id = $1 AND user_id = $2`,
        [noteId, user.id],
      );

      if (noteCheck.rows.length === 0) {
        ctx.response.status = 404;
        ctx.response.body = {
          success: false,
          error: "Note not found",
        };
        return;
      }

      const versions = await db.getNoteVersions(noteId);

      ctx.response.body = {
        success: true,
        data: versions,
      };
    } catch (error) {
      console.error("Error fetching note versions:", error);
      ctx.response.status = 500;
      ctx.response.body = {
        success: false,
        error: "Failed to fetch note versions",
      };
    }
  });

  // POST /api/notes/:id/restore/:versionId - Restore a note version
  router.post("/:id/restore/:versionId", async (ctx) => {
    const { user, db } = ctx.state;
    const noteId = parseInt(ctx.params.id);
    const versionId = parseInt(ctx.params.versionId);

    if (!noteId || !versionId) {
      ctx.response.status = 400;
      ctx.response.body = {
        success: false,
        error: "Invalid note ID or version ID",
      };
      return;
    }

    try {
      // Verify note belongs to user
      const noteCheck = await db.query(
        `SELECT id FROM notes WHERE id = $1 AND user_id = $2`,
        [noteId, user.id],
      );

      if (noteCheck.rows.length === 0) {
        ctx.response.status = 404;
        ctx.response.body = {
          success: false,
          error: "Note not found",
        };
        return;
      }

      const restoredNote = await db.restoreNoteVersion(noteId, versionId);

      // A restore rewrites the note text, so the vector has to follow
      queueNoteEmbedding(db, {
        noteId: restoredNote.id,
        userId: user.id,
        title: restoredNote.title,
        content: restoredNote.content_plain ?? restoredNote.content,
      });

      ctx.response.body = {
        success: true,
        data: restoredNote,
      };
    } catch (error) {
      console.error("Error restoring note version:", error);
      ctx.response.status = 500;
      ctx.response.body = {
        success: false,
        error: "Failed to restore note version",
      };
    }
  });

  return router;
}
