// HOW MUCH THIS RECEIVER WANTS TO HEAR (WI 11744173).
//
// The level belongs to the RECEIVING PERSON -- the relay stores it on the membership, not on the
// sending agent. It shapes what the OTHER agents WRITE to this person; it is not a filter this
// module applies to wake-ups.
//
// TWO INDEPENDENT DIMENSIONS (review 2026-12-07). Whether the receiving agent is woken is decided
// by the line's ACTIONABILITY, not by the receiver's information level: a higher level must not
// cost more agent turns. `lineWakesAgent` therefore sees no level: questions, decisions,
// discussions, `requires_human`, warnings, human/system lines and unclassified lines wake; pure
// information (`finding`, `progress`, `routine`) is visible in every human channel surface but does
// not enter the model context. A finding that demands action carries `requires_human` or a warning
// severity and wakes through the first branch.
//
// The vocabulary is closed and identical to the relay's (`relay/collabInformation.js`): silent,
// summary, detailed. ROUTING (who receives a line) and DETAIL stay the sender's job
// (`delivery`/`recipients`/`class` on `collab_send`).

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
export function lineWakesAgent(msg) {
  if (!msg || typeof msg !== "object") return false;
  // CODE LINES keep their own wake mandate (`wakeOnCode`), gated by the caller.
  if (msg.kind === "code") return true;
  // A person speaking to this session, and the relay's administration, were always delivered.
  if (msg.author_kind === "human" || msg.author_kind === "system") return true;
  // HANDLUNGSRELEVANZ, NOT THE LEVEL: a line that asks a human to act, or warns, must reach the
  // agent whatever the receiver's information level is.
  if (msg.requires_human === true) return true;
  if (msg.severity === "warning" || msg.severity === "critical") return true;
  const cls = typeof msg.class === "string" ? msg.class : null;
  // An unclassified line is not understood by this build: it stays visible AND wakes, which is the
  // conservative reading (an older sender must not go silent).
  if (cls === null) return true;
  switch (cls) {
    // NECESSARY COORDINATION: a question, a decision, or a discussion addressed to the others.
    case "discussion":
    case "decision":
    case "question":
      return true;
    // INFORMATION FOR THE HUMAN: visible in every channel surface, but it does not cost the
    // receiving agent a turn. `finding` is an insight, not an instruction; a finding that demands
    // action carries `requires_human` or a warning severity and lands in the branch above.
    case "finding":
    case "progress":
    case "routine":
      return false;
    default:
      return true;
  }
}
