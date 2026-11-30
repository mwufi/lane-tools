// The lane comment board. A preview app posts notes here (public, origin-checked, rate
// limited); agents on the lane read and resolve them with their lane token.
import { v } from "convex/values";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";

export const MAX_BODY = 4_000;
export const MAX_SCREENSHOT_BYTES = 3_000_000;
const PER_BRANCH_PER_HOUR = 120;

async function registered(ctx: QueryCtx, repo: string) {
  const r = await ctx.db.query("repos").withIndex("by_repo", (q) => q.eq("repo", repo)).unique();
  if (!r) throw new Error(`${repo} is not registered with this lane-control`);
}

export const uploadUrl = internalMutation({
  args: { repo: v.string() },
  returns: v.string(),
  handler: async (ctx, { repo }) => {
    await registered(ctx, repo);
    return await ctx.storage.generateUploadUrl();
  },
});

const fraction = v.optional(v.number());

export const create = internalMutation({
  args: {
    repo: v.string(),
    branch: v.string(),
    body: v.string(),
    path: v.string(),
    x: fraction,
    y: fraction,
    viewport: v.optional(v.object({ w: v.number(), h: v.number(), doc: v.optional(v.number()) })),
    author: v.optional(v.string()),
    persona: v.optional(v.string()),
    sha: v.optional(v.string()),
    userAgent: v.optional(v.string()),
    screenshot: v.optional(v.id("_storage")),
    now: v.number(),
  },
  returns: v.id("laneComments"),
  handler: async (ctx, { now, ...c }) => {
    await registered(ctx, c.repo);
    const body = c.body.trim();
    if (!body || body.length > MAX_BODY) throw new Error(`a comment is 1 to ${MAX_BODY} characters`);
    for (const f of [c.x, c.y]) if (f !== undefined && !(f >= 0 && f <= 1)) throw new Error("x and y are fractions of the screen, 0 to 1");
    const recent = await ctx.db
      .query("laneComments")
      .withIndex("by_repo_and_branch", (q) => q.eq("repo", c.repo).eq("branch", c.branch))
      .order("desc")
      .take(PER_BRANCH_PER_HOUR);
    if (recent.length === PER_BRANCH_PER_HOUR && recent[recent.length - 1].at > now - 3_600_000) {
      throw new Error("too many comments on this branch in the last hour; try again later");
    }
    if (c.screenshot) {
      const meta = await ctx.db.system.get("_storage", c.screenshot);
      if (!meta || meta.size > MAX_SCREENSHOT_BYTES || !(meta.contentType ?? "").startsWith("image/")) {
        if (meta) await ctx.storage.delete(c.screenshot);
        throw new Error("the screenshot must be an image under 3 MB");
      }
    }
    return await ctx.db.insert("laneComments", { ...c, body, status: "open", at: now });
  },
});

async function present(ctx: QueryCtx, c: Doc<"laneComments">) {
  return {
    id: c._id,
    body: c.body,
    path: c.path,
    x: c.x ?? null,
    y: c.y ?? null,
    viewport: c.viewport ?? null,
    author: c.author ?? null,
    persona: c.persona ?? null,
    sha: c.sha ?? null,
    userAgent: c.userAgent ?? null,
    screenshotUrl: c.screenshot ? await ctx.storage.getUrl(c.screenshot) : null,
    status: c.status,
    resolvedBy: c.resolvedBy ?? null,
    resolvedNote: c.resolvedNote ?? null,
    resolvedAt: c.resolvedAt ?? null,
    at: c.at,
  };
}

/** Newest first. `status` filters; unset returns both. */
export const list = internalQuery({
  args: { repo: v.string(), branch: v.string(), status: v.optional(v.union(v.literal("open"), v.literal("resolved"))) },
  handler: async (ctx, { repo, branch, status }) => {
    const rows = await ctx.db
      .query("laneComments")
      .withIndex("by_repo_and_branch", (q) => q.eq("repo", repo).eq("branch", branch))
      .order("desc")
      .take(300);
    const kept = status ? rows.filter((c) => c.status === status) : rows;
    return await Promise.all(kept.slice(0, 200).map((c) => present(ctx, c)));
  },
});

/** Resolve (an agent addressed it) or reopen (status "open"). */
export const setStatus = internalMutation({
  args: {
    repo: v.string(),
    branch: v.string(),
    id: v.string(),
    status: v.union(v.literal("open"), v.literal("resolved")),
    by: v.string(),
    note: v.optional(v.string()),
    now: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { repo, branch, id, status, by, note, now }) => {
    const cid = ctx.db.normalizeId("laneComments", id);
    const c = cid ? await ctx.db.get("laneComments", cid) : null;
    if (!c || c.repo !== repo || c.branch !== branch) throw new Error(`no comment ${id} on ${repo}@${branch}`);
    if (status === "resolved") {
      await ctx.db.patch("laneComments", c._id, { status, resolvedBy: by, resolvedNote: note?.slice(0, MAX_BODY), resolvedAt: now });
    } else {
      await ctx.db.patch("laneComments", c._id, { status, resolvedBy: undefined, resolvedNote: undefined, resolvedAt: undefined });
    }
    return null;
  },
});
