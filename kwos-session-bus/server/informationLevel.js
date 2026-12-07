// HOW MUCH THIS RECEIVER WANTS TO HEAR (WI 11744173).
//
// The level belongs to the RECEIVING PERSON -- the relay stores it on the membership, not on the
// sending agent -- so this module answers two questions for the plugin:
//
//   * which level does THIS session's person have in a channel (`selfInformationLevel`), and
//   * does a line belong in this session at all (`lineReachesAgent`).
//
// THE SECOND QUESTION IS THE ENFORCEMENT, not a prompt. Claude Code feeds every monitor line to
// the model as input; a line that is only progress news for the human costs a turn and tokens.
// The relay still stores and shows it (the human surfaces read the whole channel), and this filter
// decides only whether the AGENT is woken. A filter may hide only what it understands: an
// unclassified line, a human line and a system line stay visible at every level -- `silent` is
// today's behaviour, not a blackout.
//
// The vocabulary is closed and identical to the relay's (`relay/collabInformation.js`): silent,
// summary, detailed. ROUTING (who receives a line) stays the sender's job (`delivery`/`recipients`
// on `collab_send`); this file only refuses to wake a receiver who asked for less.

export const INFORMATION_LEVELS = Object.freeze(["silent", "summary", "detailed"]);
export const DEFAULT_INFORMATION_LEVEL = "silent";

const LEVEL_SET = new Set(INFORMATION_LEVELS);

export function okInformationLevel(value) {
  return typeof value === "string" && LEVEL_SET.has(value);
}

/** A member row's level; an unreadable value reads as `silent`, never as more noise. */
export function informationLevelOf(member) {
  return okInformationLevel(member?.information_level) ? member.information_level : DEFAULT_INFORMATION_LEVEL;
}

/**
 * THIS session's person in the channel, or `null`.
 *
 * `session_id` is the address the older rows carry; `sessions` and `agents` are the same fact for
 * readers that list every agent of a person (one person may hold two sessions). Matching any of
 * them is right: the level is the PERSON's, so it does not matter which of their agents asks.
 */
export function selfMember(members, sessionId) {
  if (!Array.isArray(members) || typeof sessionId !== "string" || sessionId === "") return null;
  return members.find((m) => m && (
    m.session_id === sessionId
    || (Array.isArray(m.sessions) && m.sessions.some((s) => s?.session_id === sessionId))
    || (Array.isArray(m.agents) && m.agents.some((a) => a?.session_id === sessionId))
  )) ?? null;
}

export function selfInformationLevel(members, sessionId) {
  return informationLevelOf(selfMember(members, sessionId) ?? {});
}

/**
 * Apply `event: information_level` (`{subject, information_level, changed_at}`) to the member list
 * the monitor already holds. Returns the updated member, or null when the frame says nothing
 * usable.
 *
 * THE CHANGE INSTANT IS THE ORDER (`changed_at`): two clients can switch in the same second, and a
 * late frame must not overwrite a newer state. A frame without instants is applied -- an old relay
 * that does not send them still names a real change.
 */
export function applyInformationLevelEvent(members, raw) {
  let event;
  try { event = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
  if (!event || typeof event !== "object" || !okInformationLevel(event.information_level)) return null;
  const key = typeof event.subject === "string" ? event.subject.trim().toLowerCase() : "";
  if (key === "") return null;
  if (!Array.isArray(members)) return null;
  let member = members.find((m) => typeof m?.subject === "string" && m.subject.toLowerCase() === key);
  if (!member) {
    // A person the last poll did not show yet (they joined a moment ago): keep the fact rather
    // than dropping the level until the next poll.
    member = { subject: key };
    members.push(member);
  }
  const before = Date.parse(member.information_level_changed_at ?? "");
  const after = Date.parse(event.changed_at ?? "");
  if (Number.isFinite(before) && Number.isFinite(after) && after < before) return null;
  member.information_level = event.information_level;
  if (typeof event.changed_at === "string") member.information_level_changed_at = event.changed_at;
  return member;
}

/**
 * Does this line wake the agent whose person chose `level`?
 *
 * The table the unit spec states, read in the one direction the receiving side can enforce:
 *
 *   - a HUMAN line is addressed to the people and is always read (previous behaviour);
 *   - a SYSTEM line (joined, left, paused) is administration and was always shown;
 *   - a CODE line is coordination; its own wake rule (`wakeOnCode`) already gates it;
 *   - an UNCLASSIFIED line stays visible -- a filter may hide only what it understands;
 *   - attention is level-independent: `requires_human`, severity warning/critical, and the classes
 *     finding/discussion/decision/question reach every level;
 *   - `progress` reaches summary and detailed, never silent;
 *   - `routine` ("nothing new") reaches nobody -- that is the heartbeat the spec forbids.
 *
 * The detailed-vs-summary difference is the SENDER's aggregation (one result vs an aggregated
 * stand); no line carries that distinction, so this filter does not invent one.
 */
export function lineReachesAgent(msg, level = DEFAULT_INFORMATION_LEVEL) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.kind === "code") return true;
  if (msg.author_kind === "human" || msg.author_kind === "system") return true;
  if (msg.requires_human === true) return true;
  if (msg.severity === "warning" || msg.severity === "critical") return true;
  const cls = typeof msg.class === "string" ? msg.class : null;
  if (cls === null) return true;
  switch (cls) {
    case "finding":
    case "discussion":
    case "decision":
    case "question":
      return true;
    case "progress":
      return level === "summary" || level === "detailed";
    case "routine":
      return false;
    default:
      return true;
  }
}
