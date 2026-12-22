import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';

// Atomic array add/remove using MongoDB-style operators via updateMany.
// If the operator form isn't supported, fall back to read-modify-write.
function applyOp(arr, op, value) {
  if (op === '$push') return [...arr, value];
  if (op === '$addToSet') return arr.includes(value) ? arr : [...arr, value];
  return arr.filter((v) => v !== value);
}

function opApplied(arr, op, value) {
  if (op === '$pull') return !arr.includes(value);
  if (op === '$push') return arr.some((v) => JSON.stringify(v) === JSON.stringify(value));
  return arr.includes(value);
}

// Apply the change and report failure only when the write itself fails.
// A confirmation read that lags behind must never turn a saved like into an error.
async function arrayOp(store, id, field, op, value, current = []) {
  const expected = applyOp(current, op, value);

  try {
    await store.updateMany({ id }, { [op]: { [field]: value } });
    const fresh = await store.get(id).catch(() => null);
    const arr = Array.isArray(fresh?.[field]) ? fresh[field] : null;
    if (!arr || opApplied(arr, op, value)) return arr || expected;
  } catch (err) {
    console.warn(`updateMany ${op} unsupported, using read-modify-write fallback:`, err?.message);
  }

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const rec = await store.get(id);
      const arr = Array.isArray(rec?.[field]) ? rec[field] : [];
      const next = applyOp(arr, op, value);
      await store.update(id, { [field]: next });
      return next;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 80 + Math.random() * 120));
    }
  }
  throw lastError || new Error(`Could not apply ${op} on ${field}`);
}

Deno.serve(async (req) => {
  const base44 = createClientFromRequest(req);

  // An expired or invalid session is a sign-in problem, not a server failure.
  let user = null;
  try {
    user = await base44.auth.me();
  } catch (err) {
    console.warn('togglePostLike could not resolve the signed-in user:', err?.message);
  }
  if (!user) return Response.json({ error: 'Please sign in again to like posts.' }, { status: 401 });

  try {
    const { post_id } = await req.json().catch(() => ({}));
    if (typeof post_id !== 'string' || !post_id) return Response.json({ error: 'post_id is required' }, { status: 400 });

    const store = base44.asServiceRole.entities.Post;
    let post = null;
    try { post = await store.get(post_id); } catch { post = null; }
    if (!post || (post.status && post.status !== 'active')) return Response.json({ error: 'Post not found' }, { status: 404 });

    const hasLiked = (post.likes || []).includes(user.id);
    const likes = await arrayOp(store, post_id, 'likes', hasLiked ? '$pull' : '$addToSet', user.id, post.likes || []);

    return Response.json({ likes, liked: likes.includes(user.id) });
  } catch (error) {
    console.error('togglePostLike error:', error);
    return Response.json({ error: 'Could not update like.' }, { status: 500 });
  }
});