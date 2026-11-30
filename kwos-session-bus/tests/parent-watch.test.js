import test from "node:test";
import assert from "node:assert/strict";

// Wie in listen.test.js: der Token muss VOR dem Import stehen, weil config.js ihn beim Laden liest.
process.env.KWOS_XID_ACCESS_TOKEN = "test-token";
const { parentGone, processAlive } = await import("../server/parent-watch.js");

test("derselbe, lebende Elternteil: die Sitzung lebt", () => {
  assert.equal(parentGone(4242, { ppid: 4242, alive: () => true }), false);
});

test("neu adoptiert (process.ppid != Startwert): die Sitzung ist vorbei", () => {
  // Auf POSIX adoptiert init das Kind eines toten Prozesses -- das ist die schnelle Antwort, ohne
  // sich auf eine wiederverwendete PID zu verlassen.
  assert.equal(parentGone(4242, { ppid: 1, alive: () => true }), true);
});

test("derselbe Elternteil, aber tot: die Sitzung ist vorbei", () => {
  assert.equal(parentGone(4242, { ppid: 4242, alive: () => false }), true);
});

test("ohne Elternteil (PID 0/1) wird nichts beobachtet", () => {
  assert.equal(parentGone(1, { ppid: 1, alive: () => false }), false);
  assert.equal(parentGone(0, { ppid: 0, alive: () => false }), false);
});

test("ein sicher vergebener PID ist tot, der eigene lebt", () => {
  // Die EPERM-Regel (vorhanden, nur nicht signalisierbar) steht im Modul; sie ist hier nicht
  // herstellbar, ohne einen fremden Benutzer zu brauchen. Was messbar ist, wird gemessen.
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(2_147_483_647), false);
});
