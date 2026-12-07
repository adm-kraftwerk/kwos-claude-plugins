// The information level on the RECEIVING side (WI 11744173): which level this session's person
// chose, whether a line may wake the agent, and how the `information_level` event moves the state.
//
// The relay stores and shows every line; this module only decides whether the AGENT is woken. Each
// case below is a row of the unit spec's table, so a change to the filter has to change a test
// that names the rule.
import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_INFORMATION_LEVEL,
  INFORMATION_LEVELS,
  applyInformationLevelEvent,
  informationLevelOf,
  lineReachesAgent,
  okInformationLevel,
  selfInformationLevel,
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
  assert.equal(selfInformationLevel(members, "s-me"), "silent");
  assert.equal(selfInformationLevel([{ session_id: "s-me", information_level: "detailed" }], "s-me"), "detailed");
});

test("attention reaches every level; progress only from summary; routine never", () => {
  const line = (over) => ({ author_kind: "claude", ...over });
  for (const level of INFORMATION_LEVELS) {
    for (const cls of ["finding", "discussion", "decision", "question"]) {
      assert.equal(lineReachesAgent(line({ class: cls }), level), true, `${cls} at ${level}`);
    }
    assert.equal(lineReachesAgent(line({ class: "routine" }), level), false, `routine at ${level}`);
    assert.equal(lineReachesAgent(line({ class: "progress", requires_human: true }), level), true);
    assert.equal(lineReachesAgent(line({ class: "progress", severity: "warning" }), level), true);
  }
  assert.equal(lineReachesAgent(line({ class: "progress" }), "silent"), false);
  assert.equal(lineReachesAgent(line({ class: "progress" }), "summary"), true);
  assert.equal(lineReachesAgent(line({ class: "progress" }), "detailed"), true);
});

test("human, system, code and unclassified lines stay visible -- the filter hides only what it knows", () => {
  for (const level of INFORMATION_LEVELS) {
    assert.equal(lineReachesAgent({ author_kind: "human", class: "routine", text: "x" }, level), true);
    assert.equal(lineReachesAgent({ author_kind: "system", class: "routine", text: "x" }, level), true);
    assert.equal(lineReachesAgent({ kind: "code", class: "routine" }, level), true);
    assert.equal(lineReachesAgent({ author_kind: "claude", text: "ohne Klasse" }, level), true);
    assert.equal(lineReachesAgent({ author_kind: "claude", class: "unknown-new-class" }, level), true);
  }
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
  assert.equal(selfInformationLevel(members, "s-me"), "detailed");

  // A frame from before the stored instant must not overwrite the newer value.
  assert.equal(applyInformationLevelEvent(members, {
    subject: "u-mara", information_level: "summary", changed_at: "2026-12-07T09:00:00.000Z",
  }), null);
  assert.equal(selfInformationLevel(members, "s-me"), "detailed");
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
