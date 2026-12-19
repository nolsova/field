// functions/api/sets.js
//
// POST /api/sets
// Body: { action, ...params }
//
// A SET is a group of related images that shows as ONE tile in the grid.
// The tile shows the set's cover image and opens to reveal the rest.
// An image belongs to at most one set (images.set_id, see schema-v6.sql).
//
// action: "create"        { image_ids, boards? }  → makes a new set from 2+ images.
//                                                    The cover is picked at random, once.
// action: "set_cover"     { id, image_id }        → changes which image is the cover
// action: "add_images"    { id, image_ids }       → adds more images to an existing set
// action: "remove_images" { id, image_ids }       → takes images out (they go back to the grid)
// action: "ungroup"       { id }                  → dissolves the set. Images are KEPT.
// action: "set_boards"    { id, boards }          → replaces which boards the whole set is on
//
// Nothing in this file ever deletes an image or a file in R2. The only
// DELETE statements remove set records and set-to-board placements.
//
// All actions require x-api-key header.

const MAX_SET_SIZE = 100; // a sanity limit so one bad request can't touch the whole library

export async function onRequestPost(context) {
  const { request, env } = context;

  const providedKey = request.headers.get("x-api-key");
  if (!providedKey || providedKey !== env.MOODBOARD_API_KEY) {
    return json({ error: "Unauthorized" }, 401);
  }

  try {
    const body = await request.json();
    const { action } = body;

    // ---------- create ----------
    if (action === "create") {
      const imageIds = cleanIds(body.image_ids);
      if (imageIds.length < 2) return json({ error: "A set needs at least 2 images" }, 400);
      if (imageIds.length > MAX_SET_SIZE) return json({ error: `A set can hold at most ${MAX_SET_SIZE} images` }, 400);

      // Make sure every image exists and none is already in a set
      const rows = await getImages(env, imageIds);
      if (rows.length !== imageIds.length) return json({ error: "One or more images were not found" }, 404);
      const taken = rows.filter((r) => r.set_id);
      if (taken.length > 0) {
        return json({ error: "One or more images are already in a set", image_ids: taken.map((r) => r.id) }, 409);
      }

      const id = `set-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      // Cover: picked at random ONCE, here. It only changes via "set_cover".
      const cover = imageIds[Math.floor(Math.random() * imageIds.length)];
      const boardIds = cleanIds(body.boards);

      // env.DB.batch runs every statement as one transaction: if any one
      // fails, none of them are applied, so you never get a half-made set.
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO sets (id, cover_image_id, created_at) VALUES (?, ?, ?)`)
          .bind(id, cover, Date.now()),
        env.DB.prepare(`UPDATE images SET set_id = ? WHERE id IN (${marks(imageIds)})`)
          .bind(id, ...imageIds),
        ...boardIds.map((boardId) =>
          env.DB.prepare(`INSERT OR IGNORE INTO set_boards (set_id, board_id) VALUES (?, ?)`)
            .bind(id, boardId)
        ),
      ]);
      return json({ success: true, id, cover_image_id: cover });
    }

    // Every other action works on an existing set
    const { id } = body;
    if (!id) return json({ error: "id required" }, 400);
    const set = await env.DB.prepare(`SELECT id, cover_image_id FROM sets WHERE id = ?`).bind(id).first();
    if (!set) return json({ error: "Set not found" }, 404);

    // ---------- set_cover ----------
    if (action === "set_cover") {
      const { image_id } = body;
      const img = await env.DB.prepare(`SELECT id FROM images WHERE id = ? AND set_id = ?`)
        .bind(image_id || "", id).first();
      if (!img) return json({ error: "That image is not in this set" }, 400);
      await env.DB.prepare(`UPDATE sets SET cover_image_id = ? WHERE id = ?`).bind(image_id, id).run();
      return json({ success: true });
    }

    // ---------- add_images ----------
    if (action === "add_images") {
      const imageIds = cleanIds(body.image_ids);
      if (imageIds.length === 0) return json({ error: "image_ids required" }, 400);
      const rows = await getImages(env, imageIds);
      if (rows.length !== imageIds.length) return json({ error: "One or more images were not found" }, 404);
      const taken = rows.filter((r) => r.set_id && r.set_id !== id);
      if (taken.length > 0) {
        return json({ error: "One or more images are already in another set", image_ids: taken.map((r) => r.id) }, 409);
      }
      const current = await countMembers(env, id);
      const adding = rows.filter((r) => r.set_id !== id).length;
      if (current + adding > MAX_SET_SIZE) return json({ error: `A set can hold at most ${MAX_SET_SIZE} images` }, 400);

      await env.DB.prepare(`UPDATE images SET set_id = ? WHERE id IN (${marks(imageIds)})`)
        .bind(id, ...imageIds).run();
      return json({ success: true });
    }

    // ---------- remove_images ----------
    if (action === "remove_images") {
      const imageIds = cleanIds(body.image_ids);
      if (imageIds.length === 0) return json({ error: "image_ids required" }, 400);

      // Only touches images that are actually in THIS set
      await env.DB.prepare(`UPDATE images SET set_id = NULL WHERE set_id = ? AND id IN (${marks(imageIds)})`)
        .bind(id, ...imageIds).run();

      // A set of 1 isn't a set: if fewer than 2 remain, ungroup the rest too
      const remaining = await env.DB.prepare(`SELECT id FROM images WHERE set_id = ?`).bind(id).all();
      if (remaining.results.length < 2) {
        await ungroup(env, id);
        return json({ success: true, ungrouped: true });
      }

      // If the cover was removed, pick a new random cover from what's left
      if (!remaining.results.some((r) => r.id === set.cover_image_id)) {
        const pick = remaining.results[Math.floor(Math.random() * remaining.results.length)].id;
        await env.DB.prepare(`UPDATE sets SET cover_image_id = ? WHERE id = ?`).bind(pick, id).run();
      }
      return json({ success: true, ungrouped: false });
    }

    // ---------- ungroup ----------
    if (action === "ungroup") {
      await ungroup(env, id);
      return json({ success: true });
    }

    // ---------- set_boards ----------
    if (action === "set_boards") {
      const boardIds = cleanIds(body.boards);
      // Replace the set's board placements (same approach as update.js uses for images).
      // ⚠️ The DELETE here only removes placement rows; boards and images are untouched.
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM set_boards WHERE set_id = ?`).bind(id),
        ...boardIds.map((boardId) =>
          env.DB.prepare(`INSERT OR IGNORE INTO set_boards (set_id, board_id) VALUES (?, ?)`)
            .bind(id, boardId)
        ),
      ]);
      return json({ success: true });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (err) {
    return json({ error: err.message }, 500);
  }
}

// Dissolves a set. Its images return to the grid as standalone images.
// ⚠️ The two DELETEs remove only the set's own record and its board
// placements. No image row or R2 file is ever deleted here.
// (schema-v6's ON DELETE SET NULL would also clear set_id, but we do it
// explicitly first so this never depends on that setting.)
async function ungroup(env, id) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE images SET set_id = NULL WHERE set_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM set_boards WHERE set_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM sets WHERE id = ?`).bind(id),
  ]);
}

async function getImages(env, ids) {
  const res = await env.DB.prepare(`SELECT id, set_id FROM images WHERE id IN (${marks(ids)})`)
    .bind(...ids).all();
  return res.results;
}

async function countMembers(env, id) {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM images WHERE set_id = ?`).bind(id).first();
  return row?.n || 0;
}

// Accepts an array of ids, keeps only non-empty strings, removes duplicates
function cleanIds(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim()))];
}

// "?, ?, ?" — one placeholder per id, so ids are always passed safely
// through bind() and never pasted into the SQL text itself
function marks(ids) {
  return ids.map(() => "?").join(", ");
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
