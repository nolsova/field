// functions/api/images.js
//
// GET /api/images
// Optional query params:
//   ?board=BOARD_ID   — filter to images in a specific board
//   ?tag=TAG_NAME     — filter by tag (within board if board also set)
//
// Returns each image with its tags, board memberships, and file URL.
// Also returns "sets": the groups those images belong to (see sets.js).
// Images in a set still appear in "images" (with set_id filled in), so
// older code that ignores "sets" keeps working exactly as before.

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const boardFilter = url.searchParams.get("board");
  const tagFilter = url.searchParams.get("tag");

  try {
    let images;

    if (boardFilter && tagFilter) {
      // Filter by both board AND tag
      // "On the board" means: placed there on its own (image_boards) OR
      // part of a set that's placed there as a whole (set_boards).
      images = await env.DB.prepare(`
        SELECT images.* FROM images
        WHERE (images.id IN (SELECT image_id FROM image_boards WHERE board_id = ?)
               OR images.set_id IN (SELECT set_id FROM set_boards WHERE board_id = ?))
          AND images.id IN (SELECT image_tags.image_id FROM image_tags
                            JOIN tags ON image_tags.tag_id = tags.id
                            WHERE tags.name = ?)
        ORDER BY images.uploaded_at DESC
      `).bind(boardFilter, boardFilter, tagFilter.toLowerCase()).all();
    } else if (boardFilter) {
      // Filter by board only
      // Placed on the board on its own, OR in a set that's on the board
      images = await env.DB.prepare(`
        SELECT images.* FROM images
        WHERE images.id IN (SELECT image_id FROM image_boards WHERE board_id = ?)
           OR images.set_id IN (SELECT set_id FROM set_boards WHERE board_id = ?)
        ORDER BY images.uploaded_at DESC
      `).bind(boardFilter, boardFilter).all();
    } else if (tagFilter) {
      // Filter by tag only
      images = await env.DB.prepare(`
        SELECT images.* FROM images
        JOIN image_tags ON images.id = image_tags.image_id
        JOIN tags ON image_tags.tag_id = tags.id
        WHERE tags.name = ?
        ORDER BY images.uploaded_at DESC
      `).bind(tagFilter.toLowerCase()).all();
    } else {
      // Return everything, newest first
      images = await env.DB.prepare(
        `SELECT * FROM images ORDER BY uploaded_at DESC`
      ).all();
    }

    // Fetch ALL tag links and board links in just two queries (instead of
    // two queries per image), then group them by image id in memory.
    // Workers limit how many subrequests (including D1 queries) one request
    // can make, so a per-image loop breaks as the library grows.
    const [tagLinks, boardLinks, setRows, setBoardLinks] = await Promise.all([
      env.DB.prepare(
        `SELECT image_tags.image_id, tags.name FROM image_tags
         JOIN tags ON tags.id = image_tags.tag_id`
      ).all(),
      env.DB.prepare(
        `SELECT image_id, board_id FROM image_boards`
      ).all(),
      // Sets (schema-v6): every set, plus which boards each set is on
      env.DB.prepare(
        `SELECT id, cover_image_id, created_at FROM sets`
      ).all(),
      env.DB.prepare(
        `SELECT set_id, board_id FROM set_boards`
      ).all(),
    ]);

    const tagsByImage = new Map();
    for (const row of tagLinks.results) {
      if (!tagsByImage.has(row.image_id)) tagsByImage.set(row.image_id, []);
      tagsByImage.get(row.image_id).push(row.name);
    }

    const boardsByImage = new Map();
    for (const row of boardLinks.results) {
      if (!boardsByImage.has(row.image_id)) boardsByImage.set(row.image_id, []);
      boardsByImage.get(row.image_id).push(row.board_id);
    }

    const results = images.results.map((img) => ({
      ...img,
      tags: tagsByImage.get(img.id) || [],
      boards: boardsByImage.get(img.id) || [],
      // ?v= ties the URL to the file's last-changed time. [key].js
      // caches images for a full year with "immutable" — safe and
      // correct ONLY because this version tag guarantees a URL never
      // gets reused for different bytes. Without it, a cropped image
      // (same r2_key, new bytes) would keep serving the browser's
      // year-old cached copy of the original forever.
      url: `/api/file/${img.r2_key}?v=${img.updated_at || img.uploaded_at}`,
    }));

    // Build the list of sets that have images in THIS response.
    // image_ids keeps the same newest-first order as the images list.
    // The grid shows each set as one tile using cover_image_id.
    const membersBySet = new Map();
    for (const img of results) {
      if (!img.set_id) continue;
      if (!membersBySet.has(img.set_id)) membersBySet.set(img.set_id, []);
      membersBySet.get(img.set_id).push(img.id);
    }
    const boardsBySet = new Map();
    for (const row of setBoardLinks.results) {
      if (!boardsBySet.has(row.set_id)) boardsBySet.set(row.set_id, []);
      boardsBySet.get(row.set_id).push(row.board_id);
    }
    const sets = [];
    for (const s of setRows.results) {
      const imageIds = membersBySet.get(s.id);
      if (!imageIds) continue; // none of its images are in this (filtered) view
      sets.push({
        id: s.id,
        // If the cover isn't in this view (or was deleted), fall back to
        // the newest image of the set that IS here. Nothing is saved;
        // this only affects what's shown.
        cover_image_id: imageIds.includes(s.cover_image_id) ? s.cover_image_id : imageIds[0],
        image_ids: imageIds,
        boards: boardsBySet.get(s.id) || [],
        created_at: s.created_at,
      });
    }

    return new Response(JSON.stringify({ images: results, sets }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}