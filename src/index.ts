interface Env {
  KV: KVNamespace;
  ANTHROPIC_ADMIN_KEY: string;
  SLACK_BOT_TOKEN: string;
  SLACK_CHANNEL_ID: string;
}

interface SpendSummary {
  amount: string | null;
  period_to_date_spend: string;
}

interface SpendLimitIncreaseRequest {
  id: string;
  status: "pending" | "approved" | "denied";
  actor: {
    type: string;
    user_id: string;
    name: string;
    email_address: string;
    deleted: boolean;
  };
  spend_summary: SpendSummary | null;
}

interface AnthropicListResponse<T> {
  data: T[];
  next_page: string | null;
}

interface ThreadRecord {
  channel: string;
  threadTs: string;
  requesterSlackId: string | null;
}

interface SlackMessage {
  ts: string;
  user?: string;
  text?: string;
}

const ANTHROPIC_VERSION = "2023-06-01";
const THREAD_KEY_PREFIX = "thread:";
const SLACK_ID_CACHE_PREFIX = "slackid:";
const EMAIL_ALIAS_PREFIX = "alias:";
const SLACK_ID_CACHE_TTL_SECONDS = 60 * 60 * 24 * 7;
const AUTO_APPROVAL_MULTIPLIER = 1.2;
const MIN_EXPLANATION_LENGTH = 5;
const RAISED_KEY_PREFIX = "raised:";
const OVERRIDE_LIFETIME_MS = 45 * 24 * 60 * 60 * 1000;
const SPEND_LIMIT_READS_BETA = "spend-limit-reads-2026-09-26";
// Must match the reset entry in wrangler.jsonc triggers.crons.
const RESET_CRON = "0 6 * * *";

interface RaisedRecord {
  approvedAt: number;
}

interface SpendLimit {
  id: string;
  scope: { type: string; user_id?: string };
}

async function fetchPendingRequests(env: Env): Promise<SpendLimitIncreaseRequest[]> {
  const results: SpendLimitIncreaseRequest[] = [];
  let page: string | null = null;

  do {
    const url = new URL("https://api.anthropic.com/v1/organizations/spend_limit_increase_requests");
    url.searchParams.set("status[]", "pending");
    url.searchParams.set("limit", "100");
    if (page) url.searchParams.set("page", page);

    const res = await fetch(url, {
      headers: {
        "x-api-key": env.ANTHROPIC_ADMIN_KEY,
        "anthropic-version": ANTHROPIC_VERSION,
      },
    });

    if (!res.ok) {
      throw new Error(`Anthropic API error ${res.status}: ${await res.text()}`);
    }

    const body = (await res.json()) as AnthropicListResponse<SpendLimitIncreaseRequest>;
    console.log(body);
    results.push(...body.data);
    page = body.next_page;
  } while (page);

  return results;
}

async function approveRequest(env: Env, requestId: string, amountCents: number): Promise<void> {
  const res = await fetch(
    `https://api.anthropic.com/v1/organizations/spend_limit_increase_requests/${requestId}/approve`,
    {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_ADMIN_KEY,
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify({ amount: String(amountCents), suppress_notification: true }),
    }
  );

  if (!res.ok) {
    throw new Error(`Anthropic API error ${res.status}: ${await res.text()}`);
  }
}

// Maps a Claude email to the (different) email the person uses in Slack. Managed by hand via
// `wrangler kv key put "alias:<claude email>" "<slack email>"`; see README.
async function resolveSlackEmail(env: Env, email: string): Promise<string> {
  const alias = await env.KV.get(`${EMAIL_ALIAS_PREFIX}${email.toLowerCase()}`);
  return alias?.trim() || email;
}

async function lookupSlackUserId(env: Env, claudeEmail: string): Promise<string | null> {
  // Resolve the alias before the cache so adding one takes effect despite a cached negative result.
  const email = await resolveSlackEmail(env, claudeEmail);
  const cacheKey = `${SLACK_ID_CACHE_PREFIX}${email.toLowerCase()}`;
  const cached = await env.KV.get(cacheKey);
  if (cached !== null) {
    return cached === "none" ? null : cached;
  }

  const url = new URL("https://slack.com/api/users.lookupByEmail");
  url.searchParams.set("email", email);

  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
    });
    const body = (await res.json()) as { ok: boolean; error?: string; user?: { id: string } };

    if (body.ok && body.user) {
      await env.KV.put(cacheKey, body.user.id, { expirationTtl: SLACK_ID_CACHE_TTL_SECONDS });
      return body.user.id;
    }
    // Only a definitive "no such user" is worth caching; other errors (rate limits, etc.) are transient.
    if (body.error === "users_not_found") {
      await env.KV.put(cacheKey, "none", { expirationTtl: SLACK_ID_CACHE_TTL_SECONDS });
    } else {
      console.warn(`Slack lookupByEmail failed for ${email}: ${body.error}`);
    }
  } catch (err) {
    console.warn(`Slack lookupByEmail threw for ${email}`, err);
  }
  return null;
}

async function postSlackMessage(env: Env, text: string, threadTs?: string): Promise<string> {
  const res = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({
      channel: env.SLACK_CHANNEL_ID,
      text,
      unfurl_links: false,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    }),
  });

  const body = (await res.json()) as { ok: boolean; error?: string; ts?: string };
  if (!body.ok || !body.ts) {
    throw new Error(`Slack API error: ${body.error}`);
  }
  return body.ts;
}

async function fetchThreadReplies(env: Env, channel: string, threadTs: string): Promise<SlackMessage[]> {
  const url = new URL("https://slack.com/api/conversations.replies");
  url.searchParams.set("channel", channel);
  url.searchParams.set("ts", threadTs);
  url.searchParams.set("limit", "200");

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
  });
  const body = (await res.json()) as { ok: boolean; error?: string; messages?: SlackMessage[] };
  if (!body.ok) {
    throw new Error(`Slack API error: ${body.error}`);
  }

  // conversations.replies includes the thread's parent message first; drop it.
  return (body.messages ?? []).slice(1);
}

function messageFor(request: SpendLimitIncreaseRequest, mention: string | null): string {
  const who = mention ?? `*${request.actor.name}*`;
  return `🚀 ${who} recently requested more Claude usage — sounds like you're deep into something! Mind sharing a quick note or link here about what you're building? Reply in this thread and I'll bump your limit. Others might pick up a new technique from it too. 🧵`;
}

function findExplanationReply(replies: SlackMessage[], requesterSlackId: string): SlackMessage | null {
  return (
    replies.find(
      (m) => m.user === requesterSlackId && (m.text ?? "").trim().length > MIN_EXPLANATION_LENGTH
    ) ?? null
  );
}

async function isChannelMember(env: Env, slackId: string): Promise<boolean> {
  let cursor: string | undefined;
  do {
    const url = new URL("https://slack.com/api/conversations.members");
    url.searchParams.set("channel", env.SLACK_CHANNEL_ID);
    url.searchParams.set("limit", "1000");
    if (cursor) url.searchParams.set("cursor", cursor);

    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
    });
    const body = (await res.json()) as {
      ok: boolean;
      error?: string;
      members?: string[];
      response_metadata?: { next_cursor?: string };
    };
    if (!body.ok) {
      throw new Error(`Slack API error: ${body.error}`);
    }
    if (body.members?.includes(slackId)) return true;
    cursor = body.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return false;
}

// Mentions don't notify users who aren't in the channel, so DM them a link to the thread too.
async function dmThreadLink(env: Env, slackId: string, threadTs: string): Promise<void> {
  try {
    try {
      if (await isChannelMember(env, slackId)) return;
    } catch (err) {
      // If we can't tell, a redundant DM beats a missed notification.
      console.warn(`Could not check channel membership for ${slackId}; sending DM anyway`, err);
    }

    const linkUrl = new URL("https://slack.com/api/chat.getPermalink");
    linkUrl.searchParams.set("channel", env.SLACK_CHANNEL_ID);
    linkUrl.searchParams.set("message_ts", threadTs);
    const linkRes = await fetch(linkUrl, {
      headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
    });
    const link = (await linkRes.json()) as { ok: boolean; error?: string; permalink?: string };
    if (!link.ok || !link.permalink) {
      console.warn(`Could not get permalink: ${link.error}`);
      return;
    }

    const res = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        channel: slackId,
        text: `👋 I mentioned you in a thread about your recent Claude usage request — reply there and I'll bump your limit: ${link.permalink}`,
        unfurl_links: false,
      }),
    });
    const body = (await res.json()) as { ok: boolean; error?: string };
    if (!body.ok) {
      console.warn(`Could not DM ${slackId}: ${body.error}`);
    }
  } catch (err) {
    console.warn(`Could not DM ${slackId}`, err);
  }
}

async function notifyNewRequest(env: Env, request: SpendLimitIncreaseRequest): Promise<ThreadRecord> {
  const slackId = request.actor.email_address
    ? await lookupSlackUserId(env, request.actor.email_address)
    : null;
  const mention = slackId ? `<@${slackId}>` : null;

  const ts = await postSlackMessage(env, messageFor(request, mention));
  if (slackId) {
    await dmThreadLink(env, slackId, ts);
  }
  return { channel: env.SLACK_CHANNEL_ID, threadTs: ts, requesterSlackId: slackId };
}

async function maybeAutoApprove(
  env: Env,
  request: SpendLimitIncreaseRequest,
  thread: ThreadRecord
): Promise<void> {
  // Without a resolved Slack identity we can't tell the requester's own reply apart from anyone else's.
  if (!thread.requesterSlackId) {
    console.log(`Skipping auto-approval for ${request.id}: requester has no resolved Slack ID`);
    return;
  }

  const currentAmount = request.spend_summary?.amount;
  if (currentAmount == null) return;

  const replies = await fetchThreadReplies(env, thread.channel, thread.threadTs);
  const explanation = findExplanationReply(replies, thread.requesterSlackId);
  if (!explanation) return;

  const newAmount = Math.round(parseFloat(currentAmount) * AUTO_APPROVAL_MULTIPLIER);
  await approveRequest(env, request.id, newAmount);
  await recordRaise(env, request.actor.user_id);
  await postSlackMessage(
    env,
    `✅ Thanks for the context! I've raised your limit by 20%.`,
    thread.threadTs
  );
}

async function handleRequest(env: Env, request: SpendLimitIncreaseRequest): Promise<void> {
  const threadKey = `${THREAD_KEY_PREFIX}${request.id}`;
  const stored = await env.KV.get(threadKey);

  if (!stored) {
    const thread = await notifyNewRequest(env, request);
    await env.KV.put(threadKey, JSON.stringify(thread));
    return;
  }

  const thread = JSON.parse(stored) as ThreadRecord;
  await maybeAutoApprove(env, request, thread);
}

// Keep the first approval time, so repeated raises don't extend the override's life.
async function recordRaise(env: Env, userId: string): Promise<void> {
  const key = `${RAISED_KEY_PREFIX}${userId}`;
  if (await env.KV.get(key)) return;
  await env.KV.put(key, JSON.stringify({ approvedAt: Date.now() } satisfies RaisedRecord));
}

async function fetchUserOverrideIds(env: Env): Promise<Map<string, string>> {
  const overrides = new Map<string, string>();
  let page: string | null = null;

  do {
    const url = new URL("https://api.anthropic.com/v1/organizations/spend_limits");
    url.searchParams.set("limit", "100");
    if (page) url.searchParams.set("page", page);

    const res = await fetch(url, {
      headers: {
        "x-api-key": env.ANTHROPIC_ADMIN_KEY,
        "anthropic-version": ANTHROPIC_VERSION,
        "anthropic-beta": SPEND_LIMIT_READS_BETA,
      },
    });
    if (!res.ok) {
      throw new Error(`Anthropic API error ${res.status}: ${await res.text()}`);
    }

    const body = (await res.json()) as AnthropicListResponse<SpendLimit>;
    for (const limit of body.data) {
      if (limit.scope.type === "user" && limit.scope.user_id) {
        overrides.set(limit.scope.user_id, limit.id);
      }
    }
    page = body.next_page;
  } while (page);

  return overrides;
}

async function deleteSpendLimit(env: Env, spendLimitId: string): Promise<void> {
  const res = await fetch(`https://api.anthropic.com/v1/organizations/spend_limits/${spendLimitId}`, {
    method: "DELETE",
    headers: {
      "x-api-key": env.ANTHROPIC_ADMIN_KEY,
      "anthropic-version": ANTHROPIC_VERSION,
    },
  });
  // 404 means it's already gone, which is the outcome we want.
  if (!res.ok && res.status !== 404) {
    throw new Error(`Anthropic API error ${res.status}: ${await res.text()}`);
  }
}

// Removing a user's override makes them fall back to their group/seat-tier limit.
async function resetExpiredOverrides(env: Env): Promise<void> {
  const expired: { key: string; userId: string }[] = [];
  let cursor: string | undefined;

  do {
    const list = await env.KV.list({ prefix: RAISED_KEY_PREFIX, cursor });
    for (const { name } of list.keys) {
      const stored = await env.KV.get(name);
      if (!stored) continue;
      const { approvedAt } = JSON.parse(stored) as RaisedRecord;
      if (Date.now() - approvedAt >= OVERRIDE_LIFETIME_MS) {
        expired.push({ key: name, userId: name.slice(RAISED_KEY_PREFIX.length) });
      }
    }
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);

  if (expired.length === 0) return;

  const overrides = await fetchUserOverrideIds(env);
  for (const { key, userId } of expired) {
    try {
      const overrideId = overrides.get(userId);
      if (overrideId) {
        await deleteSpendLimit(env, overrideId);
        console.log(`Removed spend limit override ${overrideId} for ${userId}`);
      }
      await env.KV.delete(key);
    } catch (err) {
      console.error(`Failed to reset override for ${userId}:`, err);
    }
  }
}

async function pollRequests(env: Env): Promise<void> {
  const pending = await fetchPendingRequests(env);
  for (const request of pending) {
    try {
      await handleRequest(env, request);
    } catch (err) {
      console.error(`Failed to process request ${request.id}:`, err);
    }
  }
}

export default {
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (controller.cron === RESET_CRON) {
      await resetExpiredOverrides(env);
    } else {
      await pollRequests(env);
    }
  },
} satisfies ExportedHandler<Env>;
