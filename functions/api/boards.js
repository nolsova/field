// functions/api/boards.js
//
// GET /api/boards — returns all boards with image count and up to 4 cover
// image URLs (the most recently added images in that board), used to render
// the mosaic cover on the boards overview screen.

export async function onRequestGet(context) {
  const { env } = context;

  try {
    const boardRows = await env.DB.prepare(
      `SELECT id, name, created_at FROM boards ORDER BY name ASC`
    ).all();

    const boards = await Promise.all(
      boardRows.results.map(async (board) => {
        // Counts images placed on the board on their own PLUS images in
        // sets placed on the board as a whole (schema-v6 set_boards).
        const countRow = await env.DB.prepare(
          `SELECT COUNT(*) as count FROM images
           WHERE id IN (SELECT image_id FROM image_boards WHERE board_id = ?)
              OR set_id IN (SELECT set_id FROM set_boards WHERE board_id = ?)`
        ).bind(board.id, board.id).first();

        // Grab up to 4 of the most recently added images for the cover mosaic
        const coverRows = await env.DB.prepare(
          `SELECT r2_key FROM images
           WHERE id IN (SELECT image_id FROM image_boards WHERE board_id = ?)
              OR set_id IN (SELECT set_id FROM set_boards WHERE board_id = ?)
           ORDER BY uploaded_at DESC
           LIMIT 4`
        ).bind(board.id, board.id).all();

        return {
          ...board,
          count: countRow?.count || 0,
          covers: coverRows.results.map((r) => `/api/file/${r.r2_key}`),
        };
      })
    );

    return new Response(JSON.stringify({ boards }), {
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
