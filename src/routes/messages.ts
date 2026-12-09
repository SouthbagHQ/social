// Direct messages (Messenger / Instagram DMs) and the Southbag Support bot. Mounted at /api/messages.
//
//   GET    /api/messages?cursor               conversations, most recent first -> { items, next, unread_count }
//                                             (items and conversations carry `streak`, see routes/streaks.ts)
//   POST   /api/messages                      { handles[], title?, body?, media_id?, post_id? } -> find-or-create
//   POST   /api/messages/support              find-or-create the viewer's Southbag Support conversation
//   GET    /api/messages/:id?before=<id>      { conversation, items (oldest -> newest), next }
//   GET    /api/messages/:id/poll?after=<id>  { items, read, title, streak } - new messages since `after`
//   POST   /api/messages/:id                  { body?, media_id?, post_id? } -> { message, reply?, streak? }
//   POST   /api/messages/:id/read             marks the conversation read for the viewer
//   PATCH  /api/messages/:id                  { title } (group chats; owners and admins only)
//   DELETE /api/messages/:id/members/me       leave a group chat (an owner leaving passes
//                                             ownership to the longest-serving admin, else member)
//
// Group chats (ad hoc multi-person chats, NOT the public/private "groups" feature):
//   POST   /api/messages/:id/members          { handles[] } any member adds people -> { conversation }
//   DELETE /api/messages/:id/members/:userId  owner/admin removes a member (admins can't remove admins)
//   PATCH  /api/messages/:id/members/:userId  owner: { role: 'admin' | 'member' } -> { conversation }
//   GET    /api/messages/:id/invites          owner/admin: active invite links -> { items }
//   POST   /api/messages/:id/invites          owner/admin: create an invite link -> { invite }
//   DELETE /api/messages/:id/invites/:code    owner/admin: revoke a link
//   POST   /api/messages/join/:code           join a group chat through an invite link
//   POST   /api/messages/:id/pins             owner/admin: { message_id } pin (max 3) -> { pinned }
//   DELETE /api/messages/:id/pins/:messageId  owner/admin: unpin -> { pinned }
//
// Members carry a role (owner | admin | member); the creator is the owner. Message bodies can
// @mention other members, which stores message_mentions rows and notifies each mentioned member.
//
// Unread = conversations where `conversations.last_message_at > conversation_members.last_read_at`
// (see routes/me.ts), so every write below keeps those two columns right.
//
// Free plan: there are no WebSockets or Durable Objects here, so the client polls. `/poll` is one
// round trip (a D1 batch of an indexed membership lookup and an indexed range scan on
// messages_conversation) and only hydrates when something is new. The client polls every ~5 s while a
// conversation is open and visible, backs off to 20-30 s after a minute of silence, pauses while the
// tab is hidden and never polls the Support conversation (its replies arrive with the send). One
// person chatting for an hour at the fast rate is ~720 requests, so the 100k requests/day free limit
// covers a few hundred hours of active chatting a day; if that stops being enough, slow the
// intervals down before reaching for anything that isn't on the free plan.

import { track } from '../lib/palantir';
import { Hono } from 'hono';
import type { AppEnv, Ctx, Env, SessionUser } from '../env';
import { body, cursor, fail, limit, placeholders, requireUser, str } from '../lib/http';
import { newId, sha256 } from '../lib/ids';
import { mediaJson, ownedReadyMedia, type MediaJson, type MediaRow } from '../lib/media';
import { notifyStatement } from '../lib/notify';
import { extractMentions, hydrate, loadVisiblePost, visibleTo, type PostJson, type PostRow } from '../lib/posts';
import { userCard, userCardColumns, userCards, type UserCard, type UserRow } from '../lib/users';
import {
  conversationStreak, streakResult, streakSelect, streakState, streakUpsert, sydneyDay, trackStreak,
  type StreakJson, type StreakRow,
} from './streaks';

const messages = new Hono<AppEnv>();

export const MAX_MESSAGE = 2000;
export const MAX_MEMBERS = 20; // people in a group chat, including its creator
export const MAX_PINS = 3; // pinned messages per group chat
const MAX_MENTIONS = 10; // @handles notified per message
const MAX_TITLE = 60;

type MemberRole = 'owner' | 'admin' | 'member';
const canAdmin = (role: string | null | undefined) => role === 'owner' || role === 'admin';

/** Unguessable invite-link code (no time prefix, unlike a message id). */
const inviteCode = () =>
  [...crypto.getRandomValues(new Uint8Array(10))].map(b => '0123456789abcdefghijklmnopqrstuvwxyz'[b % 36]).join('');

/** One-line excerpt of a message body for notifications. */
const note = (text: string, max = 80) => {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > max ? chars.slice(0, max - 1).join('') + '...' : chars.join('');
};
const SUPPORT_TITLE = 'Southbag Support';

interface ConversationRow {
  id: string;
  title: string | null;
  is_group: number;
  created_by: string | null;
  last_message_at: number;
  created_at: number;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  sender_id: string | null;
  body: string;
  media_id: string | null;
  post_id: string | null;
  payment_id: string | null;
  created_at: number;
}

/** Money sent with a message (routes/payments.ts). Amounts are in cents. */
export interface MessagePaymentJson { id: string; sender_id: string; recipient_id: string; amount: number; fees: number }

export interface MessageJson {
  id: string;
  /** null = system message (Southbag Support, or "Alice left the chat" in a group). */
  sender: UserCard | null;
  body: string;
  media: MediaJson | null;
  post: PostJson | null;
  /** A post was shared but the viewer can't see it (deleted, private, or its author blocked them). */
  post_unavailable: boolean;
  payment: MessagePaymentJson | null;
  /** Group chats: members @mentioned in the body (they were notified). */
  mentions: UserCard[];
  created_at: number;
}

const u = (col: string) => userCardColumns.split(', ').map(c => `${col}.${c}`).join(', ');
const deletedAccount = (id: string): UserCard => ({ id, handle: 'deleted', name: 'Deleted account', avatar_url: null, verified: false });

/** Support conversations get a stable id per person, so find-or-create is a primary-key lookup. */
const supportId = async (userId: string) => `support-${(await sha256(`southbag-support:${userId}`)).slice(0, 22)}`;
const isSupport = (id: string) => id.startsWith('support-');

// -- Southbag Support replies ---------------------------------------------

const WELCOME = 'How can we help?';

/** Any later message in the conversation gets one of these. */
const FOLLOW_UPS = [
  'Thanks. We have added this to your ticket.',
  'A support agent will reply as soon as possible.',
  'We are looking into this and will reply here.',
  'You can manage your account at identity.southbag.cc.',
];

const TOPICS: [RegExp, string][] = [
  [/\b(password|sign ?in|log ?in|login|two-factor|2fa)\b/i, 'For help signing in, go to identity.southbag.cc and choose "Forgot password".'],
  [/\b(delete|close|deactivate)\b.*\baccount\b|\baccount\b.*\b(delete|close|deactivate)\b/i, 'You can close your account at identity.southbag.cc.'],
  [/\b(report|abuse|harass\w*|spam)\b/i, 'Thanks for letting us know. Our team will review this.'],
  [/\b(thanks|thank you|cheers)\b/i, 'You are welcome. Is there anything else we can help with?'],
];

/** The first message opens a ticket; later messages get a short acknowledgement. */
function supportReply(message: string, first: boolean): string {
  if (first) return `Thanks for contacting Southbag Support. We have created ticket number ${100000 + Math.floor(Math.random() * 900000)}.`;
  const topic = TOPICS.find(([re]) => re.test(message));
  if (topic) return topic[1];
  return FOLLOW_UPS[Math.floor(Math.random() * FOLLOW_UPS.length)];
}

// -- Helpers --------------------------------------------------------------

/** Loads the conversation if the viewer is a member (plus their last_read_at and role), otherwise 404s. */
async function memberOf(env: Env, viewerId: string, id: string): Promise<ConversationRow & { last_read_at: number; role: MemberRole }> {
  const row = await env.DB.prepare(`SELECT c.*, cm.last_read_at, cm.role FROM conversations c
      JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ? WHERE c.id = ?`)
    .bind(viewerId, id).first<ConversationRow & { last_read_at: number; role: MemberRole }>();
  if (!row) fail(404, 'Conversation not found.');
  return row;
}

/** Other members (cards) and everyone's last_read_at and role, for one conversation. */
async function membersOf(env: Env, id: string) {
  const { results } = await env.DB.prepare(`SELECT cm.last_read_at, cm.role, ${u('u')} FROM conversation_members cm
      JOIN users u ON u.id = cm.user_id WHERE cm.conversation_id = ? ORDER BY cm.joined_at`)
    .bind(id).all<UserRow & { last_read_at: number; role: MemberRole }>();
  return results;
}

function conversationJson(conv: ConversationRow, viewerId: string, members: (UserRow & { last_read_at: number; role: MemberRole })[], streak: StreakRow | null = null) {
  const others = members.filter(m => m.id !== viewerId);
  const me = members.find(m => m.id === viewerId);
  return {
    id: conv.id,
    title: isSupport(conv.id) ? SUPPORT_TITLE : conv.title,
    is_group: Boolean(conv.is_group),
    is_support: isSupport(conv.id),
    members: others.map(userCard),
    member_count: members.length,
    /** Every member's role (owner | admin | member), keyed by user id. */
    roles: Object.fromEntries(members.map(m => [m.id, m.role])),
    /** The viewer's own role in a group chat; null in one-to-one conversations. */
    viewer_role: conv.is_group ? me?.role ?? 'member' : null,
    created_by: conv.created_by,
    created_at: conv.created_at,
    last_message_at: conv.last_message_at,
    last_read_at: me?.last_read_at ?? 0,
    /** Other members' read positions, for "Seen by ...". */
    read: Object.fromEntries(others.map(m => [m.id, m.last_read_at])),
    /** One-to-one conversations only: the live message streak with the other person, or null. */
    streak: conv.is_group || isSupport(conv.id) ? null : streakState(streak),
  };
}

async function loadConversationJson(env: Env, viewerId: string, id: string) {
  const [conv, members, streak] = await Promise.all([
    env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(id).first<ConversationRow>(),
    membersOf(env, id),
    isSupport(id) ? null : conversationStreak(env, viewerId, id).first<StreakRow>(),
  ]);
  if (!conv) fail(404, 'Conversation not found.');
  return conversationJson(conv, viewerId, members, streak);
}

/** Message rows -> JSON, batching senders, files and shared posts (which respect post visibility). */
async function hydrateMessages(env: Env, viewer: SessionUser, rows: MessageRow[]): Promise<MessageJson[]> {
  if (!rows.length) return [];
  const mediaIds = [...new Set(rows.map(m => m.media_id).filter((x): x is string => Boolean(x)))];
  const postIds = [...new Set(rows.map(m => m.post_id).filter((x): x is string => Boolean(x)))];
  const paymentIds = [...new Set(rows.map(m => m.payment_id).filter((x): x is string => Boolean(x)))];
  const [users, mentionRes, mediaRes, posts, paymentRes] = await Promise.all([
    userCards(env, rows.map(m => m.sender_id || '')),
    env.DB.prepare(`SELECT mm.message_id, ${u('mu')} FROM message_mentions mm JOIN users mu ON mu.id = mm.user_id
        WHERE mm.message_id IN (${placeholders(rows.length)})`).bind(...rows.map(m => m.id)).all<UserRow & { message_id: string }>(),
    mediaIds.length
      ? env.DB.prepare(`SELECT * FROM media WHERE status = 'ready' AND id IN (${placeholders(mediaIds.length)})`).bind(...mediaIds).all<MediaRow>()
      : Promise.resolve({ results: [] as MediaRow[] }),
    postIds.length
      ? (async () => {
          const v = visibleTo(viewer.id);
          const { results } = await env.DB.prepare(`SELECT p.* FROM posts p WHERE p.id IN (${placeholders(postIds.length)})
              AND p.deleted_at IS NULL AND ${v.sql}`).bind(...postIds, ...v.params).all<PostRow>();
          return new Map((await hydrate(env, viewer, results)).map(p => [p.id, p]));
        })()
      : Promise.resolve(new Map<string, PostJson>()),
    paymentIds.length
      ? env.DB.prepare(`SELECT id, sender_id, recipient_id, amount, fees FROM payments WHERE id IN (${placeholders(paymentIds.length)})`)
        .bind(...paymentIds).all<MessagePaymentJson>()
      : Promise.resolve({ results: [] as MessagePaymentJson[] }),
  ]);
  const media = new Map(mediaRes.results.map(m => [m.id, mediaJson(m)]));
  const payments = new Map(paymentRes.results.map(p => [p.id, p]));
  const mentions = new Map<string, UserCard[]>();
  for (const row of mentionRes.results) {
    if (!mentions.has(row.message_id)) mentions.set(row.message_id, []);
    mentions.get(row.message_id)!.push(userCard(row));
  }
  return rows.map(m => {
    const post = m.post_id ? posts.get(m.post_id) ?? null : null;
    return {
      id: m.id,
      sender: m.sender_id ? users.get(m.sender_id) ?? deletedAccount(m.sender_id) : null,
      body: m.body,
      media: m.media_id ? media.get(m.media_id) ?? null : null,
      post,
      post_unavailable: Boolean(m.post_id && !post),
      payment: m.payment_id ? payments.get(m.payment_id) ?? null : null,
      mentions: mentions.get(m.id) ?? [],
      created_at: m.created_at,
    };
  });
}

const systemMessage = (env: Env, conversationId: string, text: string, now: number) =>
  env.DB.prepare('INSERT INTO messages (id, conversation_id, sender_id, body, created_at) VALUES (?, ?, NULL, ?, ?)')
    .bind(newId(now), conversationId, text, now);

export const bumpConversation = (env: Env, conversationId: string, now: number) =>
  env.DB.prepare('UPDATE conversations SET last_message_at = MAX(last_message_at, ?) WHERE id = ?').bind(now, conversationId);

interface SendInput { body?: unknown; media_id?: unknown; post_id?: unknown }

/** Whether a send request carries anything at all. */
const hasContent = (input: SendInput) =>
  Boolean((typeof input.body === 'string' && input.body.trim()) || input.media_id || input.post_id);

/** The pinned messages of a conversation, newest pin first, hydrated for the viewer. */
async function loadPins(env: Env, viewer: SessionUser, conversationId: string): Promise<MessageJson[]> {
  const { results } = await env.DB.prepare(`SELECT m.* FROM message_pins p JOIN messages m ON m.id = p.message_id
      WHERE p.conversation_id = ? ORDER BY p.pinned_at DESC`).bind(conversationId).all<MessageRow>();
  return hydrateMessages(env, viewer, results);
}

/**
 * Validates and stores one message from `user` in `conv` (membership already checked), keeping
 * last_message_at and the sender's last_read_at right. In the Support conversation it also stores
 * the bot's reply in the same batch.
 */
async function send(c: Ctx, user: SessionUser, conv: ConversationRow, input: SendInput): Promise<{
  message: MessageJson;
  reply: MessageJson | null;
  /** One-to-one conversations: the streak after this message; `extended` when it completed today's streak day. */
  streak?: (StreakJson & { extended: boolean }) | null;
}> {
  const env = c.env;
  const text = typeof input.body === 'string' ? input.body.trim() : '';
  if ([...text].length > MAX_MESSAGE)
    fail(422, `Messages are limited to ${MAX_MESSAGE.toLocaleString('en-AU')} characters.`);

  let media: MediaRow | null = null;
  if (input.media_id != null && input.media_id !== '') {
    if (typeof input.media_id !== 'string') fail(422, 'Attachment not found.');
    try {
      [media] = await ownedReadyMedia(env, user.id, [input.media_id]);
    } catch {
      fail(422, 'The attachment has not finished uploading.');
    }
  }
  let post: PostRow | null = null;
  if (input.post_id != null && input.post_id !== '') {
    if (typeof input.post_id !== 'string') fail(422, 'Post not found.');
    post = await loadVisiblePost(env, user.id, input.post_id);
    if (!post || post.deleted_at) fail(404, 'Post not found.');
  }
  if (!text && !media && !post)
    fail(422, 'Write a message first.');

  const support = isSupport(conv.id);
  // One-to-one: the other person (for the streak) and whether either of you blocked the other.
  let otherId: string | null = null;
  if (!conv.is_group && !support) {
    const other = await env.DB.prepare(`SELECT cm.user_id, b.blocker_id FROM conversation_members cm LEFT JOIN blocks b
        ON (b.blocker_id = cm.user_id AND b.blocked_id = ?1) OR (b.blocker_id = ?1 AND b.blocked_id = cm.user_id)
        WHERE cm.conversation_id = ?2 AND cm.user_id != ?1 LIMIT 1`).bind(user.id, conv.id).first<{ user_id: string; blocker_id: string | null }>();
    if (other?.blocker_id) fail(403, other.blocker_id === user.id
      ? 'You have blocked this person. Unblock them to send messages.'
      : 'This person is not accepting messages from you.');
    otherId = other?.user_id ?? null;
  }

  // Group chats: @mentions of other members are stored, and each mentioned member is notified.
  let mentioned: UserRow[] = [];
  if (conv.is_group && !support && text) {
    const handles = extractMentions(text).slice(0, MAX_MENTIONS);
    if (handles.length) {
      const { results } = await env.DB.prepare(`SELECT ${userCardColumns} FROM users u
          JOIN conversation_members cm ON cm.user_id = u.id AND cm.conversation_id = ?
          WHERE lower(u.handle) IN (${placeholders(handles.length)}) AND u.id != ?`)
        .bind(conv.id, ...handles, user.id).all<UserRow>();
      mentioned = results;
    }
  }

  const now = Date.now();
  const id = newId(now);
  const statements: D1PreparedStatement[] = [
    env.DB.prepare('INSERT INTO messages (id, conversation_id, sender_id, body, media_id, post_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, conv.id, user.id, text, media?.id ?? null, post?.id ?? null, now),
  ];
  for (const m of mentioned) {
    statements.push(env.DB.prepare('INSERT OR IGNORE INTO message_mentions (message_id, user_id) VALUES (?, ?)').bind(id, m.id));
    const s = notifyStatement(env, {
      userId: m.id, actorId: user.id, type: 'mention',
      body: `${user.name} mentioned you in ${conv.title ? `"${conv.title}"` : 'a group chat'}: ${note(text)}`,
      link: `/messages/${conv.id}`,
    });
    if (s) statements.push(s);
  }
  let reply: MessageJson | null = null;
  let readAt = now;
  if (support) {
    // The reply is 1 ms younger so it sorts after the message it answers.
    const at = now + 1;
    const asked = await env.DB.prepare('SELECT 1 FROM messages WHERE conversation_id = ? AND sender_id IS NOT NULL LIMIT 1')
      .bind(conv.id).first();
    const replyText = supportReply(text, !asked);
    const replyId = newId(at);
    statements.push(env.DB.prepare('INSERT INTO messages (id, conversation_id, sender_id, body, created_at) VALUES (?, ?, NULL, ?, ?)')
      .bind(replyId, conv.id, replyText, at));
    reply = { id: replyId, sender: null, body: replyText, media: null, post: null, post_unavailable: false, payment: null, mentions: [], created_at: at };
    readAt = at;
  }
  statements.push(
    bumpConversation(env, conv.id, readAt),
    env.DB.prepare('UPDATE conversation_members SET last_read_at = MAX(last_read_at, ?) WHERE conversation_id = ? AND user_id = ?')
      .bind(readAt, conv.id, user.id),
  );
  // Streak: one upsert (it only writes on the sender's first message of the day) and a read back.
  const streakAt = statements.length;
  const tick = otherId ? streakUpsert(env, user.id, otherId, now) : null;
  if (tick && otherId) statements.push(tick.statement, streakSelect(env, user.id, otherId));
  const results = await env.DB.batch(statements);
  track(c, 'social_message_sent', { message_id: id, conversation_id: conv.id, body: text.slice(0, 2000), has_media: Boolean(media), shared_post_id: post?.id ?? null });
  let streak: (StreakJson & { extended: boolean }) | null = null;
  if (tick) {
    streak = streakResult(results[streakAt].results[0] as { current: number; last_day: string | null } | undefined,
      results[streakAt + 1].results[0] as StreakRow | undefined, tick.day);
    trackStreak(c, streak);
  }

  return {
    message: {
      id,
      sender: userCard(user),
      body: text,
      media: media ? mediaJson(media) : null,
      post: post ? (await hydrate(env, user, [post]))[0] : null,
      post_unavailable: false,
      payment: null,
      mentions: mentioned.map(userCard),
      created_at: now,
    },
    reply,
    ...(tick ? { streak } : {}),
  };
}

// -- Routes ---------------------------------------------------------------

messages.get('/', async c => {
  const user = requireUser(c);
  const size = limit(c, 20, 50);
  // Cursor: "<last_message_at>.<id>" of the last conversation on the previous page.
  const cur = cursor(c);
  const dot = cur ? cur.indexOf('.') : -1;
  const after = cur && dot > 0 ? { at: Number(cur.slice(0, dot)), id: cur.slice(dot + 1) } : null;

  // Empty 1:1s someone else started (they clicked "Message" and said nothing) stay hidden.
  const [{ results: rows }, unread] = await Promise.all([
    c.env.DB.prepare(`SELECT c.*, cm.last_read_at FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id
        WHERE cm.user_id = ?1
          AND (c.is_group = 1 OR c.created_by = ?1 OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id))
          ${after ? 'AND (c.last_message_at < ?2 OR (c.last_message_at = ?2 AND c.id < ?3))' : ''}
        ORDER BY c.last_message_at DESC, c.id DESC LIMIT ${size + 1}`)
      .bind(user.id, ...(after ? [after.at, after.id] : [])).all<ConversationRow & { last_read_at: number }>(),
    after ? Promise.resolve(null) : c.env.DB.prepare(`SELECT COUNT(*) AS n FROM conversation_members cm
        JOIN conversations cv ON cv.id = cm.conversation_id WHERE cm.user_id = ? AND cv.last_message_at > cm.last_read_at`)
      .bind(user.id).first<{ n: number }>(),
  ]);
  const convs = rows.slice(0, size);
  const ids = convs.map(r => r.id);
  const members = new Map<string, UserCard[]>();
  const last = new Map<string, MessageRow>();
  const streakRows = new Map<string, Pick<StreakRow, 'current' | 'longest' | 'last_day'>>();
  if (ids.length) {
    const inIds = placeholders(ids.length);
    const [memberRes, lastRes] = await Promise.all([
      // Members, plus the viewer's streak with the other person in one-to-ones (a primary-key lookup each).
      c.env.DB.prepare(`SELECT cm.conversation_id, ${u('u')}, s.current AS s_current, s.longest AS s_longest, s.last_day AS s_last_day
          FROM conversation_members cm JOIN users u ON u.id = cm.user_id
          JOIN conversations cv ON cv.id = cm.conversation_id
          LEFT JOIN streaks s ON cv.is_group = 0 AND s.user_a = MIN(cm.user_id, ?) AND s.user_b = MAX(cm.user_id, ?)
          WHERE cm.conversation_id IN (${inIds}) AND cm.user_id != ? ORDER BY cm.joined_at`)
        .bind(user.id, user.id, ...ids, user.id)
        .all<UserRow & { conversation_id: string; s_current: number | null; s_longest: number | null; s_last_day: string | null }>(),
      // Newest message per conversation: one indexed lookup each via messages_conversation.
      c.env.DB.prepare(`SELECT m.* FROM conversations c JOIN messages m
          ON m.id = (SELECT id FROM messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1)
          WHERE c.id IN (${inIds})`).bind(...ids).all<MessageRow>(),
    ]);
    for (const m of memberRes.results) {
      if (!members.has(m.conversation_id)) members.set(m.conversation_id, []);
      members.get(m.conversation_id)!.push(userCard(m));
      if (m.s_current != null) streakRows.set(m.conversation_id, { current: m.s_current, longest: m.s_longest ?? 0, last_day: m.s_last_day });
    }
    for (const m of lastRes.results) last.set(m.conversation_id, m);
  }

  const today = sydneyDay();
  const items = convs.map(conv => {
    const m = last.get(conv.id);
    return {
      id: conv.id,
      title: isSupport(conv.id) ? SUPPORT_TITLE : conv.title,
      is_group: Boolean(conv.is_group),
      is_support: isSupport(conv.id),
      members: members.get(conv.id) ?? [],
      last_message: m ? {
        body: [...m.body].slice(0, 140).join(''),
        sender_id: m.sender_id,
        created_at: m.created_at,
        kind: m.payment_id ? 'payment' : m.post_id ? 'post' : m.media_id ? 'media' : 'text',
      } : null,
      unread: conv.last_message_at > conv.last_read_at,
      last_message_at: conv.last_message_at,
      streak: conv.is_group || isSupport(conv.id) ? null : streakState(streakRows.get(conv.id), today),
    };
  });
  const lastConv = convs[convs.length - 1];
  return c.json({
    items,
    next: rows.length > size && lastConv ? `${lastConv.last_message_at}.${lastConv.id}` : null,
    ...(unread ? { unread_count: unread.n } : {}),
  });
});

/**
 * The one-to-one conversation between two people, created if there isn't one yet (without any
 * messages; the caller adds one). Used by payments. Blocks are the caller's to check.
 */
export async function directConversationId(env: Env, userId: string, otherId: string, now: number): Promise<string> {
  const existing = await env.DB.prepare(`SELECT c.id FROM conversation_members a
      JOIN conversation_members b ON b.conversation_id = a.conversation_id AND b.user_id = ?
      JOIN conversations c ON c.id = a.conversation_id
      WHERE a.user_id = ? AND c.is_group = 0 ORDER BY c.created_at LIMIT 1`)
    .bind(otherId, userId).first<{ id: string }>();
  if (existing) return existing.id;
  const id = newId(now);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO conversations (id, title, is_group, created_by, last_message_at, created_at) VALUES (?, NULL, 0, ?, ?, ?)')
      .bind(id, userId, now, now),
    env.DB.prepare('INSERT INTO conversation_members (conversation_id, user_id, last_read_at, joined_at) VALUES (?, ?, ?, ?)')
      .bind(id, userId, now, now),
    env.DB.prepare('INSERT INTO conversation_members (conversation_id, user_id, last_read_at, joined_at) VALUES (?, ?, 0, ?)')
      .bind(id, otherId, now),
  ]);
  return id;
}

messages.post('/', async c => {
  const user = requireUser(c);
  const input = await body<SendInput & { handles?: unknown; title?: unknown }>(c);
  const handles = Array.isArray(input.handles)
    ? [...new Set(input.handles.filter((h): h is string => typeof h === 'string')
        .map(h => h.trim().replace(/^@/, '').toLowerCase()).filter(Boolean))]
    : [];
  if (!handles.length) fail(422, 'Choose at least one person.');
  if (handles.length > MAX_MEMBERS)
    fail(422, `Group chats are limited to ${MAX_MEMBERS} people, including you.`);

  const { results: found } = await c.env.DB.prepare(`SELECT ${userCardColumns} FROM users WHERE handle IN (${placeholders(handles.length)})`)
    .bind(...handles).all<UserRow>();
  const missing = handles.find(h => !found.some(f => f.handle.toLowerCase() === h));
  if (missing) fail(404, `No account called @${missing}.`);
  const others = found.filter(f => f.id !== user.id);
  if (!others.length) fail(422, 'You cannot message yourself.');
  if (others.length + 1 > MAX_MEMBERS)
    fail(422, `Group chats are limited to ${MAX_MEMBERS} people, including you.`);

  const otherIds = others.map(o => o.id);
  const inOthers = placeholders(otherIds.length);
  const { results: blocks } = await c.env.DB.prepare(`SELECT blocker_id, blocked_id FROM blocks
      WHERE (blocker_id IN (${inOthers}) AND blocked_id = ?) OR (blocker_id = ? AND blocked_id IN (${inOthers}))`)
    .bind(...otherIds, user.id, user.id, ...otherIds).all<{ blocker_id: string; blocked_id: string }>();
  const blockedBy = blocks.find(b => b.blocked_id === user.id);
  if (blockedBy) fail(403, `@${others.find(o => o.id === blockedBy.blocker_id)!.handle} is not accepting messages from you.`);
  const iBlocked = blocks.find(b => b.blocker_id === user.id);
  if (iBlocked) fail(403, `You blocked @${others.find(o => o.id === iBlocked.blocked_id)!.handle}. Unblock them first.`);

  const now = Date.now();
  let conv: ConversationRow | null = null;
  let created = false;
  const withMessage = hasContent(input);

  if (others.length === 1) {
    conv = await c.env.DB.prepare(`SELECT c.* FROM conversation_members a
        JOIN conversation_members b ON b.conversation_id = a.conversation_id AND b.user_id = ?
        JOIN conversations c ON c.id = a.conversation_id
        WHERE a.user_id = ? AND c.is_group = 0 ORDER BY c.created_at LIMIT 1`)
      .bind(others[0].id, user.id).first<ConversationRow>();
  }
  if (!conv) {
    created = true;
    const isGroup = others.length > 1;
    conv = {
      id: newId(now),
      title: isGroup ? str(input.title, MAX_TITLE) || null : null,
      is_group: isGroup ? 1 : 0,
      created_by: user.id,
      last_message_at: now,
      created_at: now,
    };
    // A new group is news for everyone in it (unread); an empty 1:1 is not news for anyone yet.
    const othersReadAt = isGroup || withMessage ? 0 : now;
    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare('INSERT INTO conversations (id, title, is_group, created_by, last_message_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(conv.id, conv.title, conv.is_group, user.id, now, now),
      c.env.DB.prepare(`INSERT INTO conversation_members (conversation_id, user_id, last_read_at, joined_at, role) VALUES (?, ?, ?, ?, ?)`)
        .bind(conv.id, user.id, now, now, isGroup ? 'owner' : 'member'),
      ...others.map(o => c.env.DB.prepare('INSERT INTO conversation_members (conversation_id, user_id, last_read_at, joined_at) VALUES (?, ?, ?, ?)')
        .bind(conv!.id, o.id, othersReadAt, now)),
    ];
    if (isGroup) statements.push(systemMessage(c.env, conv.id, `${user.name} started a group chat.`, now));
    await c.env.DB.batch(statements);
  }

  const sent = withMessage ? await send(c, user, conv, input) : null;
  const conversation = await loadConversationJson(c.env, user.id, conv.id);
  return c.json({ conversation, created, ...(sent ? { message: sent.message } : {}) }, created ? 201 : 200);
});

messages.post('/support', async c => {
  const user = requireUser(c);
  const id = await supportId(user.id);
  const existing = await c.env.DB.prepare('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?')
    .bind(id, user.id).first();
  if (!existing) {
    const now = Date.now();
    await c.env.DB.batch([
      c.env.DB.prepare(`INSERT OR IGNORE INTO conversations (id, title, is_group, created_by, last_message_at, created_at)
          VALUES (?, ?, 0, NULL, ?, ?)`).bind(id, SUPPORT_TITLE, now, now),
      c.env.DB.prepare(`INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, last_read_at, joined_at)
          VALUES (?, ?, ?, ?)`).bind(id, user.id, now, now),
      c.env.DB.prepare(`INSERT INTO messages (id, conversation_id, sender_id, body, created_at)
          SELECT ?, ?, NULL, ?, ? WHERE NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = ?)`)
        .bind(newId(now), id, WELCOME, now, id),
    ]);
  }
  return c.json({ conversation: await loadConversationJson(c.env, user.id, id), created: !existing }, existing ? 200 : 201);
});

messages.get('/:id', async c => {
  const user = requireUser(c);
  const id = c.req.param('id');
  const size = limit(c, 30, 50);
  const before = c.req.query('before') || null;
  const [conv, members, page, streak] = await Promise.all([
    memberOf(c.env, user.id, id),
    membersOf(c.env, id),
    c.env.DB.prepare(`SELECT * FROM messages WHERE conversation_id = ? ${before ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`)
      .bind(id, ...(before ? [before] : []), size + 1).all<MessageRow>(),
    isSupport(id) ? null : conversationStreak(c.env, user.id, id).first<StreakRow>(),
  ]);
  const rows = page.results.slice(0, size).reverse();
  const [items, pinned] = await Promise.all([
    hydrateMessages(c.env, user, rows),
    conv.is_group ? loadPins(c.env, user, id) : Promise.resolve([] as MessageJson[]),
  ]);
  return c.json({
    conversation: { ...conversationJson(conv, user.id, members, streak), last_read_at: conv.last_read_at },
    items,
    next: page.results.length > size ? rows[0].id : null,
    pinned,
  });
});

messages.get('/:id/poll', async c => {
  const user = requireUser(c);
  const id = c.req.param('id');
  const after = c.req.query('after') || '';
  // One round trip: members (membership check + read positions + title), anything newer than `after`
  // and, in one-to-ones, the streak row (a primary-key lookup), so the other person sees it extend.
  const [membersRes, newRes, streakRes] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT cm.user_id, cm.last_read_at, c.title FROM conversation_members cm
        JOIN conversations c ON c.id = cm.conversation_id WHERE cm.conversation_id = ?`).bind(id),
    c.env.DB.prepare('SELECT * FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id LIMIT 51').bind(id, after),
    ...(isSupport(id) ? [] : [conversationStreak(c.env, user.id, id)]),
  ]);
  const members = membersRes.results as { user_id: string; last_read_at: number; title: string | null }[];
  if (!members.some(m => m.user_id === user.id)) fail(404, 'Conversation not found.');
  const rows = (newRes.results as unknown as MessageRow[]).slice(0, 50);
  return c.json({
    items: await hydrateMessages(c.env, user, rows),
    more: newRes.results.length > 50,
    read: Object.fromEntries(members.filter(m => m.user_id !== user.id).map(m => [m.user_id, m.last_read_at])),
    title: isSupport(id) ? SUPPORT_TITLE : members[0]?.title ?? null,
    streak: streakState(streakRes?.results[0] as StreakRow | undefined),
  });
});

messages.post('/:id', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  const sent = await send(c, user, conv, await body<SendInput>(c));
  return c.json(sent, 201);
});

messages.post('/:id/read', async c => {
  const user = requireUser(c);
  const id = c.req.param('id');
  // Never behind last_message_at, so a clock difference between Workers can't leave it "unread".
  const { meta } = await c.env.DB.prepare(`UPDATE conversation_members
      SET last_read_at = MAX(last_read_at, ?, (SELECT last_message_at FROM conversations WHERE id = ?))
      WHERE conversation_id = ? AND user_id = ?`).bind(Date.now(), id, id, user.id).run();
  if (!meta.changes) fail(404, 'Conversation not found.');
  return c.json({ ok: true });
});

messages.patch('/:id', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (!conv.is_group) fail(422, 'Only group chats can be renamed.');
  if (!canAdmin(conv.role)) fail(403, 'Only owners and admins can rename this chat.');
  const input = await body(c);
  const title = str(input.title, MAX_TITLE) || null;
  const now = Date.now();
  const note = title ? `${user.name} renamed the chat to "${title}".` : `${user.name} removed the chat name.`;
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE conversations SET title = ? WHERE id = ?').bind(title, conv.id),
    systemMessage(c.env, conv.id, note, now),
    bumpConversation(c.env, conv.id, now),
    c.env.DB.prepare('UPDATE conversation_members SET last_read_at = MAX(last_read_at, ?) WHERE conversation_id = ? AND user_id = ?').bind(now, conv.id, user.id),
  ]);
  return c.json({ conversation: await loadConversationJson(c.env, user.id, conv.id) });
});

messages.delete('/:id/members/me', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (isSupport(conv.id)) fail(422, 'Southbag Support cannot be left.');
  if (!conv.is_group) fail(422, 'One-to-one conversations cannot be left.');
  const now = Date.now();
  let note = `${user.name} left the chat.`;
  const statements: D1PreparedStatement[] = [
    c.env.DB.prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?').bind(conv.id, user.id),
  ];
  // An owner leaving hands ownership to the longest-serving admin, else the longest-serving member.
  if (conv.role === 'owner') {
    const next = await c.env.DB.prepare(`SELECT cm.user_id, u.name FROM conversation_members cm JOIN users u ON u.id = cm.user_id
        WHERE cm.conversation_id = ? AND cm.user_id != ?
        ORDER BY CASE cm.role WHEN 'admin' THEN 0 ELSE 1 END, cm.joined_at LIMIT 1`)
      .bind(conv.id, user.id).first<{ user_id: string; name: string }>();
    if (next) {
      statements.push(c.env.DB.prepare(`UPDATE conversation_members SET role = 'owner' WHERE conversation_id = ? AND user_id = ?`).bind(conv.id, next.user_id));
      note = `${user.name} left the chat. ${next.name} is now the owner.`;
    }
  }
  statements.push(
    systemMessage(c.env, conv.id, note, now),
    bumpConversation(c.env, conv.id, now),
  );
  await c.env.DB.batch(statements);
  return c.json({ ok: true });
});

// -- Group chats: members, roles, invite links and pins ---------------------

/** Handles from a request body: deduped, lowercase, without the leading @. */
function handleList(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((h): h is string => typeof h === 'string')
        .map(h => h.trim().replace(/^@/, '').toLowerCase()).filter(Boolean))]
    : [];
}

/** Resolves handles to accounts, 404ing on the first unknown one. */
async function resolveHandles(env: Env, handles: string[]): Promise<UserRow[]> {
  if (!handles.length) return [];
  const { results: found } = await env.DB.prepare(`SELECT ${userCardColumns} FROM users WHERE handle IN (${placeholders(handles.length)})`)
    .bind(...handles).all<UserRow>();
  const missing = handles.find(h => !found.some(f => f.handle.toLowerCase() === h));
  if (missing) fail(404, `No account called @${missing}.`);
  return found;
}

/** Blocks in either direction between `userId` and any of `otherIds`. */
async function blocksBetween(env: Env, userId: string, otherIds: string[]) {
  if (!otherIds.length) return [];
  const inOthers = placeholders(otherIds.length);
  const { results } = await env.DB.prepare(`SELECT blocker_id, blocked_id FROM blocks
      WHERE (blocker_id IN (${inOthers}) AND blocked_id = ?) OR (blocker_id = ? AND blocked_id IN (${inOthers}))`)
    .bind(...otherIds, userId, userId, ...otherIds).all<{ blocker_id: string; blocked_id: string }>();
  return results;
}

messages.post('/:id/members', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (!conv.is_group) fail(422, 'People can only be added to group chats.');
  const handles = handleList((await body(c)).handles);
  if (!handles.length) fail(422, 'Choose at least one person.');

  const found = await resolveHandles(c.env, handles);
  const ids = found.map(f => f.id);
  const { results: existing } = await c.env.DB.prepare(`SELECT user_id FROM conversation_members
      WHERE conversation_id = ? AND user_id IN (${placeholders(ids.length)})`).bind(conv.id, ...ids).all<{ user_id: string }>();
  const inChat = new Set(existing.map(e => e.user_id));
  const fresh = found.filter(f => f.id !== user.id && !inChat.has(f.id));
  if (!fresh.length) fail(422, 'Everyone named is already in this chat.');

  const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM conversation_members WHERE conversation_id = ?')
    .bind(conv.id).first<{ n: number }>();
  if ((count?.n ?? 0) + fresh.length > MAX_MEMBERS)
    fail(422, `Group chats are limited to ${MAX_MEMBERS} people, including you.`);

  const blocks = await blocksBetween(c.env, user.id, fresh.map(f => f.id));
  const blockedBy = blocks.find(b => b.blocked_id === user.id);
  if (blockedBy) fail(403, `@${fresh.find(o => o.id === blockedBy.blocker_id)!.handle} is not accepting messages from you.`);
  const iBlocked = blocks.find(b => b.blocker_id === user.id);
  if (iBlocked) fail(403, `You blocked @${fresh.find(o => o.id === iBlocked.blocked_id)!.handle}. Unblock them first.`);

  const now = Date.now();
  const names = fresh.map(f => f.name).join(', ');
  const statements: D1PreparedStatement[] = [
    ...fresh.map(f => c.env.DB.prepare('INSERT INTO conversation_members (conversation_id, user_id, last_read_at, joined_at) VALUES (?, ?, 0, ?)')
      .bind(conv.id, f.id, now)),
    systemMessage(c.env, conv.id, `${user.name} added ${names}.`, now),
    bumpConversation(c.env, conv.id, now),
    c.env.DB.prepare('UPDATE conversation_members SET last_read_at = MAX(last_read_at, ?) WHERE conversation_id = ? AND user_id = ?').bind(now, conv.id, user.id),
  ];
  for (const f of fresh) {
    const s = notifyStatement(c.env, {
      userId: f.id, actorId: user.id, type: 'system',
      body: `${user.name} added you to ${conv.title ? `the group chat "${conv.title}"` : 'a group chat'}.`,
      link: `/messages/${conv.id}`,
    });
    if (s) statements.push(s);
  }
  await c.env.DB.batch(statements);
  return c.json({ conversation: await loadConversationJson(c.env, user.id, conv.id) }, 201);
});

messages.delete('/:id/members/:userId', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (!conv.is_group) fail(422, 'Only group chats have removable members.');
  const targetId = c.req.param('userId');
  if (targetId === user.id) fail(422, 'Use Leave to remove yourself.');
  if (!canAdmin(conv.role)) fail(403, 'Only owners and admins can remove people.');
  const target = await c.env.DB.prepare(`SELECT cm.role, ${u('u')} FROM conversation_members cm
      JOIN users u ON u.id = cm.user_id WHERE cm.conversation_id = ? AND cm.user_id = ?`)
    .bind(conv.id, targetId).first<(UserRow & { role: MemberRole })>();
  if (!target) fail(404, 'That person is not in this chat.');
  if (target.role === 'owner') fail(403, 'The owner cannot be removed.');
  if (target.role === 'admin' && conv.role !== 'owner') fail(403, 'Only the owner can remove an admin.');
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?').bind(conv.id, targetId),
    systemMessage(c.env, conv.id, `${user.name} removed ${target.name}.`, now),
    bumpConversation(c.env, conv.id, now),
  ]);
  return c.json({ ok: true });
});

messages.patch('/:id/members/:userId', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (!conv.is_group) fail(422, 'Only group chats have member roles.');
  if (conv.role !== 'owner') fail(403, 'Only the owner can manage admins.');
  const targetId = c.req.param('userId');
  if (targetId === user.id) fail(422, 'You own this chat already.');
  const input = await body(c);
  const role = input.role === 'admin' ? 'admin' : input.role === 'member' ? 'member' : null;
  if (!role) fail(422, 'Role must be "admin" or "member".');
  const target = await c.env.DB.prepare(`SELECT cm.role, ${u('u')} FROM conversation_members cm
      JOIN users u ON u.id = cm.user_id WHERE cm.conversation_id = ? AND cm.user_id = ?`)
    .bind(conv.id, targetId).first<(UserRow & { role: MemberRole })>();
  if (!target) fail(404, 'That person is not in this chat.');
  if (target.role === role) return c.json({ conversation: await loadConversationJson(c.env, user.id, conv.id) });
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE conversation_members SET role = ? WHERE conversation_id = ? AND user_id = ?').bind(role, conv.id, targetId),
    systemMessage(c.env, conv.id, role === 'admin' ? `${user.name} made ${target.name} an admin.` : `${user.name} dismissed ${target.name} as an admin.`, now),
    bumpConversation(c.env, conv.id, now),
  ]);
  return c.json({ conversation: await loadConversationJson(c.env, user.id, conv.id) });
});

// Invite links. The `url` is a frontend path; the API join is POST /api/messages/join/:code.
const inviteJson = (row: { code: string; created_by: string | null; created_at: number }) => ({
  code: row.code,
  url: `/messages/join/${row.code}`,
  created_by: row.created_by,
  created_at: row.created_at,
});

messages.get('/:id/invites', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (!conv.is_group) fail(422, 'Only group chats have invite links.');
  if (!canAdmin(conv.role)) fail(403, 'Only owners and admins can see invite links.');
  const { results } = await c.env.DB.prepare('SELECT * FROM conversation_invites WHERE conversation_id = ? AND revoked_at IS NULL ORDER BY created_at DESC')
    .bind(conv.id).all<{ code: string; created_by: string | null; created_at: number }>();
  return c.json({ items: results.map(inviteJson) });
});

messages.post('/:id/invites', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (!conv.is_group) fail(422, 'Only group chats have invite links.');
  if (!canAdmin(conv.role)) fail(403, 'Only owners and admins can create invite links.');
  const row = { code: inviteCode(), created_by: user.id, created_at: Date.now() };
  await c.env.DB.prepare('INSERT INTO conversation_invites (code, conversation_id, created_by, created_at) VALUES (?, ?, ?, ?)')
    .bind(row.code, conv.id, user.id, row.created_at).run();
  return c.json({ invite: inviteJson(row) }, 201);
});

messages.delete('/:id/invites/:code', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (!conv.is_group) fail(422, 'Only group chats have invite links.');
  if (!canAdmin(conv.role)) fail(403, 'Only owners and admins can revoke invite links.');
  const { meta } = await c.env.DB.prepare('UPDATE conversation_invites SET revoked_at = ? WHERE code = ? AND conversation_id = ? AND revoked_at IS NULL')
    .bind(Date.now(), c.req.param('code'), conv.id).run();
  if (!meta.changes) fail(404, 'Invite link not found.');
  return c.json({ ok: true });
});

messages.post('/join/:code', async c => {
  const user = requireUser(c);
  const invite = await c.env.DB.prepare(`SELECT i.code, i.created_by AS invited_by, c.* FROM conversation_invites i
      JOIN conversations c ON c.id = i.conversation_id
      WHERE i.code = ? AND i.revoked_at IS NULL AND c.is_group = 1`)
    .bind(c.req.param('code')).first<ConversationRow & { code: string; invited_by: string | null }>();
  if (!invite) fail(404, 'This invite link is invalid or has been revoked.');
  const existing = await c.env.DB.prepare('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?')
    .bind(invite.id, user.id).first();
  if (existing) return c.json({ conversation: await loadConversationJson(c.env, user.id, invite.id), joined: false });

  const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM conversation_members WHERE conversation_id = ?')
    .bind(invite.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_MEMBERS) fail(422, `Group chats are limited to ${MAX_MEMBERS} people.`);
  // A block in either direction with the person who created the link closes it to the joiner.
  if (invite.invited_by && (await blocksBetween(c.env, user.id, [invite.invited_by])).length)
    fail(403, 'You cannot join this chat.');

  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO conversation_members (conversation_id, user_id, last_read_at, joined_at) VALUES (?, ?, 0, ?)')
      .bind(invite.id, user.id, now),
    systemMessage(c.env, invite.id, `${user.name} joined via an invite link.`, now),
    bumpConversation(c.env, invite.id, now),
  ]);
  return c.json({ conversation: await loadConversationJson(c.env, user.id, invite.id), joined: true }, 201);
});

messages.post('/:id/pins', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (!conv.is_group) fail(422, 'Only group chats have pinned messages.');
  if (!canAdmin(conv.role)) fail(403, 'Only owners and admins can pin messages.');
  const input = await body(c);
  const messageId = typeof input.message_id === 'string' ? input.message_id : '';
  const msg = await c.env.DB.prepare('SELECT id FROM messages WHERE id = ? AND conversation_id = ?').bind(messageId, conv.id).first();
  if (!msg) fail(404, 'Message not found.');
  const existing = await c.env.DB.prepare('SELECT 1 FROM message_pins WHERE conversation_id = ? AND message_id = ?')
    .bind(conv.id, messageId).first();
  if (existing) return c.json({ pinned: await loadPins(c.env, user, conv.id) });
  const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM message_pins WHERE conversation_id = ?')
    .bind(conv.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_PINS) fail(422, `Only ${MAX_PINS} messages can be pinned. Unpin one first.`);
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO message_pins (conversation_id, message_id, pinned_by, pinned_at) VALUES (?, ?, ?, ?)')
      .bind(conv.id, messageId, user.id, now),
    systemMessage(c.env, conv.id, `${user.name} pinned a message.`, now),
    bumpConversation(c.env, conv.id, now),
    c.env.DB.prepare('UPDATE conversation_members SET last_read_at = MAX(last_read_at, ?) WHERE conversation_id = ? AND user_id = ?').bind(now, conv.id, user.id),
  ]);
  return c.json({ pinned: await loadPins(c.env, user, conv.id) }, 201);
});

messages.delete('/:id/pins/:messageId', async c => {
  const user = requireUser(c);
  const conv = await memberOf(c.env, user.id, c.req.param('id'));
  if (!conv.is_group) fail(422, 'Only group chats have pinned messages.');
  if (!canAdmin(conv.role)) fail(403, 'Only owners and admins can unpin messages.');
  const { meta } = await c.env.DB.prepare('DELETE FROM message_pins WHERE conversation_id = ? AND message_id = ?')
    .bind(conv.id, c.req.param('messageId')).run();
  if (!meta.changes) fail(404, 'That message is not pinned.');
  const now = Date.now();
  await c.env.DB.batch([
    systemMessage(c.env, conv.id, `${user.name} unpinned a message.`, now),
    bumpConversation(c.env, conv.id, now),
  ]);
  return c.json({ pinned: await loadPins(c.env, user, conv.id) });
});

export default messages;
