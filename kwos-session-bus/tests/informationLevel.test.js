// The information level on the RECEIVING side (WI 11744173; two dimensions, review 2026-12-07).
//
// The level belongs to the RECEIVING PERSON and shapes what the OTHER agents write. Whether THIS
// agent is woken is a different question and must not depend on the level: a higher level may not
// cost more agent turns. These cases pin both halves -- the vocabulary/state and the actionability
// matrix.
import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_INFORMATION_LEVEL,
  INFORMATION_LEVELS,
  applyInformationLevelEvent,
  informationLevelOf,
  lineWakesAgent,
  okInformationLevel,
  selfMember,
} from "../server/informationLevel.js";

test("the vocabulary is the three words, with silent as the default", () => {
  assert.deepEqual([...INFORMATION_LEVELS], ["silent", "summary", "detailed"]);
  assert.equal(DEFAULT_INFORMATION_LEVEL, "silent");
  for (const value of INFORMATION_LEVELS) assert.equal(okInformationLevel(value), true);
  for (const value of ["", "loud", "SILENT", null, undefined, 1, {}]) {
    assert.equal(okInformationLevel(value), false);
  }
});

test("an unreadable member reads as silent", () => {
  assert.equal(informationLevelOf({ information_level: "detailed" }), "detailed");
  assert.equal(informationLevelOf({ information_level: "loud" }), "silent");
  assert.equal(informationLevelOf({}), "silent");
  assert.equal(informationLevelOf(null), "silent");
});

test("the session is found by its address or by any agent of its person", () => {
  const members = [
    { subject: "u-mara", session_id: "s-other" },
    { subject: "u-tim", agents: [{ session_id: "s-me" }] },
  ];
  assert.equal(selfMember(members, "s-me")?.subject, "u-tim");
  assert.equal(selfMember(members, "s-missing"), null);
});

test("actionable lines wake, pure information does not -- at every level (the level is not an input)", () => {
  const line = (over) => ({ author_kind: "claude", ...over });
  for (const cls of ["question", "decision", "discussion"]) {
    assert.equal(lineWakesAgent(line({ class: cls })), true, cls);
  }
  for (const cls of ["finding", "progress", "routine"]) {
    assert.equal(lineWakesAgent(line({ class: cls })), false, cls);
  }
  // A finding that demands action reaches the agent through the actionability flags.
  assert.equal(lineWakesAgent(line({ class: "finding", requires_human: true })), true);
  assert.equal(lineWakesAgent(line({ class: "finding", severity: "warning" })), true);
  assert.equal(lineWakesAgent(line({ class: "progress", severity: "critical" })), true);
});

test("human, system, code and unclassified lines stay visible -- the filter hides only what it knows", () => {
  assert.equal(lineWakesAgent({ author_kind: "human", class: "routine", text: "x" }), true);
  assert.equal(lineWakesAgent({ author_kind: "system", class: "routine", text: "x" }), true);
  assert.equal(lineWakesAgent({ kind: "code", class: "routine" }), true);
  assert.equal(lineWakesAgent({ author_kind: "claude", text: "ohne Klasse" }), true);
  assert.equal(lineWakesAgent({ author_kind: "claude", class: "unknown-new-class" }), true);
});

test("the change event moves the member it names and ignores a stale one", () => {
  const members = [
    { subject: "u-mara", session_id: "s-me", information_level: "silent",
      information_level_changed_at: "2026-12-07T10:00:00.000Z" },
  ];
  const changed = applyInformationLevelEvent(members, JSON.stringify({
    subject: "U-MARA", information_level: "detailed", changed_at: "2026-12-07T10:01:00.000Z",
  }));
  assert.equal(changed?.subject, "u-mara");
  assert.equal(informationLevelOf(members[0]), "detailed");

  // A frame from before the stored instant must not overwrite the newer value.
  assert.equal(applyInformationLevelEvent(members, {
    subject: "u-mara", information_level: "summary", changed_at: "2026-12-07T09:00:00.000Z",
  }), null);
  assert.equal(informationLevelOf(members[0]), "detailed");
});

test("a change for a person the poll has not shown yet is kept, not dropped", () => {
  const members = [];
  applyInformationLevelEvent(members, {
    subject: "u-new", information_level: "summary", changed_at: "2026-12-07T10:00:00.000Z",
  });
  assert.equal(members.length, 1);
  assert.equal(members[0].subject, "u-new");
  assert.equal(members[0].information_level, "summary");
});

test("an unreadable or nameless event changes nothing", () => {
  const members = [{ subject: "u-mara", information_level: "silent" }];
  assert.equal(applyInformationLevelEvent(members, "not json"), null);
  assert.equal(applyInformationLevelEvent(members, { subject: "u-mara", information_level: "loud" }), null);
  assert.equal(applyInformationLevelEvent(members, { information_level: "summary" }), null);
  assert.equal(members[0].information_level, "silent");
});
