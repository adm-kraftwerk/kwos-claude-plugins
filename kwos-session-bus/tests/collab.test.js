import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFetchMock } from "./helpers/fetch-mock.js";
import { gitText } from "../server/codeGit.js";

// kwcollab-Client (WI 11482928): welche Session in welchem Kanal ist, und was ein 409 bedeutet.
//
// KWOS_XID_ACCESS_TOKEN MUSS vor dem Laden von config.js gesetzt sein (s. relay-client.test.js).
process.env.KWOS_XID_ACCESS_TOKEN = "test-token";
process.env.KWOS_CLIENT_ID = "test-client";
const { config } = await import("../server/config.js");
const collab = await import("../server/collab.js");

// The session's own id, as the launcher wrote it. Explicit on purpose: membership is decided per
// ADDRESS since WI 11551159, and a session without an id is in no channel -- the old test only
// passed because both sides were `undefined`.
config.sessionId = config.sessionId ?? "sess-self";

const jsonResponse = (body, status = 200) =>
  Promise.resolve({
    ok: status < 400,
    status,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(body),
    json: async () => body,
  });

const collabRow = (over = {}) => ({
  collab_id: "7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c",
  workitem: "11482928",
  title: "Gateway: 502 nur auf einem Rechner",
  my_status: "joined",
  my_role: "member",
  members: [{ subject: "u-mara", display_name: "Mara K.", session_id: config.sessionId, status: "joined" }],
  ...over,
});

test("myJoinedCollabs: nimmt nur Kanaele, in denen GENAU DIESE Session sitzt", async () => {
  // Eine Person kann in mehreren Kanaelen sein, und ihre andere Session kann im selben sein --
  // unterschieden wird ueber die session_id der Mitgliedszeile, nicht ueber den Login.
  const mock = installFetchMock(() =>
    jsonResponse({
      collabs: [
        collabRow(),
        collabRow({ collab_id: "aaaaaaaa-0000-0000-0000-000000000000", members: [{ subject: "u-jonas", session_id: "eine-andere-session", status: "joined" }] }),
        collabRow({ collab_id: "bbbbbbbb-0000-0000-0000-000000000000", my_status: "invited" }),
      ],
    })
  );
  try {
    const joined = await collab.myJoinedCollabs();
    assert.equal(joined.length, 1);
    assert.equal(joined[0].collab_id, "7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c");
  } finally { mock.restore(); }
});

test("myInvitations: die offenen Einladungen dieses Logins", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ collabs: [collabRow(), collabRow({ collab_id: "bbbbbbbb-0000-0000-0000-000000000000", my_status: "invited" })] })
  );
  try {
    const invites = await collab.myInvitations();
    assert.deepEqual(invites.map((c) => c.collab_id), ["bbbbbbbb-0000-0000-0000-000000000000"]);
  } finally { mock.restore(); }
});

test("resolveCollab: genau ein Kanal -> keine collab_id noetig", async () => {
  const mock = installFetchMock(() => jsonResponse({ collabs: [collabRow()] }));
  try {
    const c = await collab.resolveCollab();
    assert.equal(c.workitem, "11482928");
  } finally { mock.restore(); }
});

test("resolveCollab: MEHRERE Kanaele -> Fehler, der sie alle nennt (kein stiller erster Treffer)", async () => {
  // Der stille Griff zum ersten Kanal wuerde in den falschen Kanal schreiben -- das ist der
  // Fehler, den dieser Test verhindert.
  const mock = installFetchMock(() =>
    jsonResponse({
      collabs: [
        collabRow(),
        collabRow({ collab_id: "cccccccc-0000-0000-0000-000000000000", workitem: "11499999" }),
      ],
    })
  );
  try {
    await assert.rejects(() => collab.resolveCollab(), (err) => {
      assert.match(err.message, /mehreren Collabs/);
      assert.match(err.message, /11482928/);
      assert.match(err.message, /11499999/);
      return true;
    });
    const chosen = await collab.resolveCollab("cccccccc-0000-0000-0000-000000000000");
    assert.equal(chosen.workitem, "11499999");
  } finally { mock.restore(); }
});

test("resolveCollab: kein Kanal -> sagt, dass der Beitritt in der Oberflaeche passiert", async () => {
  const mock = installFetchMock(() => jsonResponse({ collabs: [] }));
  try {
    await assert.rejects(() => collab.resolveCollab(), (err) => {
      assert.match(err.message, /in keinem Collab/);
      assert.match(err.message, /Sitzungsliste|Fenster/);
      return true;
    });
  } finally { mock.restore(); }
});

test("resolveCollab: ein Kanal, aus dem diese Session raus ist, zaehlt nicht", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ collabs: [collabRow({ members: [{ subject: "u-mara", session_id: config.sessionId, status: "kicked" }] })] })
  );
  try {
    await assert.rejects(() => collab.resolveCollab(), /in keinem Collab/);
  } finally { mock.restore(); }
});

test("sendCollabMessage: schickt als claude MIT der eigenen session_id", async () => {
  const mock = installFetchMock(() => jsonResponse({ message: { seq: 3 }, claude_streak: 4 }, 201));
  try {
    const out = await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "Befund");
    assert.equal(out.claude_streak, 4);
    const body = JSON.parse(mock.calls[0].init.body);
    assert.equal(body.author_kind, "claude");
    assert.equal(body.session_id, config.sessionId);
    assert.match(mock.calls[0].url, /\/v1\/collabs\/7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c\/messages$/);
  } finally { mock.restore(); }
});

test("listCollabMessages: since_seq wird zum Vorwaerts-Cursor, limit bleibt begrenzt", async () => {
  // WI 11744029: der Lesepfad neben der Quittung. Der Cursor heisst auf dem Draht `after` -- ein
  // `since` waere eine zweite Schreibweise derselben Frage.
  const mock = installFetchMock(() =>
    jsonResponse({ messages: [{ seq: 5 }, { seq: 6 }], has_more: false, oldest_seq: 5, after: 4 })
  );
  try {
    const page = await collab.listCollabMessages("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", { sinceSeq: 4, limit: 20 });
    assert.match(mock.calls[0].url, /\/v1\/collabs\/7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c\/history\?after=4&limit=20$/);
    assert.deepEqual(page.messages.map((m) => m.seq), [5, 6]);
    assert.equal(page.has_more, false);
    assert.equal(page.oldest_seq, 5);
  } finally { mock.restore(); }
});

test("listCollabMessages: ohne Cursor fragt sie die neueste Seite, ohne erfundene Parameter", async () => {
  const mock = installFetchMock(() => jsonResponse({ messages: [], has_more: false, oldest_seq: null }));
  try {
    const page = await collab.listCollabMessages("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c");
    assert.match(mock.calls[0].url, /\/history$/);
    assert.deepEqual(page.messages, []);
  } finally { mock.restore(); }
});

test("listCollabMessages: eine nicht aufsteigende Seite wird verweigert, nicht ausgegeben", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ messages: [{ seq: 6 }, { seq: 5 }], has_more: false, oldest_seq: 5 })
  );
  try {
    await assert.rejects(
      () => collab.listCollabMessages("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c"),
      /nicht aufsteigend/
    );
  } finally { mock.restore(); }
});

test("listCollabMessages: eine Seite am oder unter dem Cursor ist die ungefilterte neueste Seite", async () => {
  // Ein Relay ohne `after` antwortet mit der neuesten Seite; sie faengt nicht NACH dem Cursor an.
  const mock = installFetchMock(() =>
    jsonResponse({ messages: [{ seq: 3 }, { seq: 4 }], has_more: false, oldest_seq: 3 })
  );
  try {
    await assert.rejects(
      () => collab.listCollabMessages("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", { sinceSeq: 10 }),
      /nicht angewendet/
    );
  } finally { mock.restore(); }
});

test("listCollabMessages: ohne Cursor-Echo wird eine Seite verweigert, auch wenn alle Zeilen NACH dem Cursor liegen", async () => {
  // Der gefaehrliche Fall: der Cursor liegt weit zurueck, die neueste Seite liegt komplett
  // darueber -- die Zeilenpruefung allein kann das nicht erkennen, das Echo schon.
  const mock = installFetchMock(() =>
    jsonResponse({ messages: [{ seq: 200 }, { seq: 201 }], has_more: false, oldest_seq: 200 })
  );
  try {
    await assert.rejects(
      () => collab.listCollabMessages("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", { sinceSeq: 100 }),
      /nicht angewendet/
    );
  } finally { mock.restore(); }
});

test("clampSummary: was der Relay nicht annimmt, kostet die Kurzform und nie die Nachricht", () => {
  // Ein Modell schreibt zwei Saetze oder einen sehr langen: der Relay wuerde mit 400 antworten, und
  // die GANZE Nachricht fiele mit. Also wird hier gefaltet, was nicht als eine Zeile durchgeht.
  assert.equal(collab.clampSummary("  Diff in drei Dateien, tsc gruen.  "), "Diff in drei Dateien, tsc gruen.");
  assert.equal(collab.clampSummary("erste Zeile\nzweite Zeile"), "erste Zeile zweite Zeile");
  assert.equal(collab.clampSummary(""), null);
  assert.equal(collab.clampSummary("   \n  "), null);
  assert.equal(collab.clampSummary(undefined), null);
  assert.equal(collab.clampSummary(42), null);
  const long = collab.clampSummary(`${"Wort ".repeat(200)}Ende`);
  assert.ok(long.length <= collab.SUMMARY_MAX, `zu lang: ${long.length}`);
  assert.ok(long.endsWith("…"));
  assert.ok(!long.includes("\n"));
});

test("sendCollabMessage: die Kurzform faehrt nur mit, wenn es eine gibt (WI 11538037)", async () => {
  const mock = installFetchMock(() => jsonResponse({ message: { seq: 3 }, claude_streak: 1 }, 201));
  try {
    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "Diff im Anhang", null, false,
      "  Diff in drei Dateien, tsc gruen.  ");
    assert.equal(JSON.parse(mock.calls[0].init.body).summary, "Diff in drei Dateien, tsc gruen.");
    // Mehrzeilig oder zu lang: was hinausgeht, ist EINE Zeile innerhalb der Grenze des Relays.
    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "Diff im Anhang", null, false,
      `Befund im Anhang.\n${"Wort ".repeat(120)}`);
    const sent = JSON.parse(mock.calls[1].init.body).summary;
    assert.ok(!sent.includes("\n"));
    assert.ok(sent.length <= collab.SUMMARY_MAX);
    // Ohne Kurzform geht das Feld NICHT hinaus: der Relay faellt dann auf die erste Textzeile
    // zurueck, und ein leerer String waere dort ein 400.
    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "kurz");
    assert.equal("summary" in JSON.parse(mock.calls[2].init.body), false);
    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "kurz", null, false, "   ");
    assert.equal("summary" in JSON.parse(mock.calls[3].init.body), false);
  } finally { mock.restore(); }
});

test("classificationOf: das geschlossene Vokabular, und ein Tippfehler kostet nur die Klasse", () => {
  // Der Relay antwortet auf eine unbekannte Klasse mit 400. Hier wird sie verworfen, wie die
  // Kurzform: eine falsch geschriebene Klasse darf die Nachricht nicht kosten.
  assert.deepEqual(collab.classificationOf({ class: "finding", severity: "warning", requires_human: true, targets: ["00MK1234"] }),
    { class: "finding", severity: "warning", requires_human: true, targets: ["00MK1234"] });
  assert.deepEqual(collab.classificationOf({ class: "urgent" }), {});
  assert.deepEqual(collab.classificationOf({ severity: "fatal" }), {});
  assert.deepEqual(collab.classificationOf({ class: "routine", requires_human: "yes" }), { class: "routine" });
  assert.deepEqual(collab.classificationOf({ class: "progress", targets: ["ok", 3, ""] }), { class: "progress", targets: ["ok"] });
  assert.deepEqual(collab.classificationOf({}), {});
  assert.deepEqual(collab.classificationOf(), {});
});

test("sendCollabMessage: die Klasse faehrt mit, wenn es eine gibt (WI 11600876)", async () => {
  const mock = installFetchMock(() => jsonResponse({ message: { seq: 4 }, claude_streak: 0 }, 201));
  try {
    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "Befund", null, false, null,
      { class: "finding", severity: "warning" });
    const body = JSON.parse(mock.calls[0].init.body);
    assert.equal(body.class, "finding");
    assert.equal(body.severity, "warning");
    // Ohne Angabe bleibt der Rumpf, wie er war: ein alter Relay sieht keinen Unterschied.
    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "kurz");
    const bare = JSON.parse(mock.calls[1].init.body);
    assert.equal("class" in bare, false);
    assert.equal("requires_human" in bare, false);
    assert.equal("targets" in bare, false);
  } finally { mock.restore(); }
});

test("sendCollabMessage: die Pause (409) wird als Satz weitergereicht, nicht als Retry", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ error: "paused after 10 claude messages without a human" }, 409)
  );
  try {
    await assert.rejects(() => collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "nochmal"), (err) => {
      assert.match(err.message, /409/);
      assert.match(err.message, /paused after 10/);
      return true;
    });
  } finally { mock.restore(); }
});

test("acquireLease: ein Abschnittskonflikt nennt den Halter im Fehler", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ error: "section held by someone else", holder: "u-jonas", expires_at: "2026-10-15T12:00:00Z" }, 409)
  );
  try {
    await assert.rejects(
      () => collab.acquireLease("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", { subjectId: "s", section: "## Preisblatt" }),
      (err) => {
        assert.match(err.message, /gehalten von u-jonas/);
        return true;
      }
    );
  } finally { mock.restore(); }
});

test("acquireLease: schickt Abschnitt and TTL, ohne exclusive zu setzen (Server-Default)", async () => {
  const mock = installFetchMock(() => jsonResponse({ lease: { lease_id: "l1" } }, 201));
  try {
    await collab.acquireLease("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", {
      subjectId: "11111111-1111-1111-1111-111111111111", section: "## Preisblatt", ttlSec: 600, reason: "schreibe",
    });
    const body = JSON.parse(mock.calls[0].init.body);
    assert.deepEqual(body, {
      subject_id: "11111111-1111-1111-1111-111111111111",
      section: "## Preisblatt",
      ttl_sec: 600,
      reason: "schreibe",
    });
  } finally { mock.restore(); }
});

test("acquireLease: der Aufrufer BENENNT den Gegenstand, statt einen zu suchen", async () => {
  // Feldmeldung 2026-10-20: der Agent konnte einen Gegenstand nicht anlegen, und der Mensch, den
  // er danach fragte, hatte dafuer keinen Knopf. Wer in ein Dokument schreibt, weiss welches es
  // ist -- `subject_kind` + `subject_ref` gehen so hinaus, der Relay legt die Zeile an.
  const mock = installFetchMock(() => jsonResponse({ lease: { lease_id: "l1", section: "## Preisblatt" } }, 201));
  try {
    await collab.acquireLease("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", {
      subject: { kind: "file", ref: "kwterm/node/src/agent.ts", title: "agent.ts" },
      section: "## Preisblatt",
    });
    const body = JSON.parse(mock.calls[0].init.body);
    assert.deepEqual(body, {
      subject: { kind: "file", ref: "kwterm/node/src/agent.ts", title: "agent.ts" },
      section: "## Preisblatt",
    });
    assert.equal("subject_id" in body, false, "ein leerer subject_id ging mit hinaus");
  } finally { mock.restore(); }
});

test("sendCollabMessage: die eigene Menschen-Zeile wird gemerkt, sonst nichts", async () => {
  const { takeOwnHumanLine, forgetOwnHumanLines } = await import("../server/ownHumanLines.js");
  forgetOwnHumanLines();
  const mock = installFetchMock(() => jsonResponse({ message: { seq: 3 }, claude_streak: 0 }, 201));
  try {
    // Als AGENT geschrieben: die wirft der Empfang ohnehin ueber `from_session` weg.
    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "Befund");
    assert.equal(takeOwnHumanLine(3), false, "eine Agenten-Zeile wurde gemerkt");

    // Als MENSCH weitergereicht: genau die kaeme sonst als Monitor-Zeile zurueck.
    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "Frage von Steffen", null, true);
    assert.equal(takeOwnHumanLine(3), true, "die eigene Menschen-Zeile wurde nicht gemerkt");
  } finally { mock.restore(); }
});

test("releaseLease: DELETE auf die Lease-URL", async () => {
  const mock = installFetchMock(() => Promise.resolve({ ok: true, status: 204, headers: { get: () => null } }));
  try {
    await collab.releaseLease("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "l1");
    assert.equal(mock.calls[0].init.method, "DELETE");
    assert.match(mock.calls[0].url, /\/leases\/l1$/);
  } finally { mock.restore(); }
});

test("getCollabAttachment: Bilder bleiben Bilder, Text bleibt Text", async () => {
  const bytes = Buffer.from("diff --git a/x b/x");
  const mock = installFetchMock(() =>
    Promise.resolve({
      ok: true, status: 200,
      headers: { get: () => "text/x-diff" },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    })
  );
  try {
    const out = await collab.getCollabAttachment("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "aaaaaaaa-1111-1111-1111-111111111111");
    assert.equal(out.mimeType, "text/x-diff");
    assert.equal(Buffer.from(out.data, "base64").toString(), "diff --git a/x b/x");
  } finally { mock.restore(); }
});

// ── Eine einzelne Kanal-Nachricht (WI 11536314) ──────────────────────────────────────────────
// Die geteilte Monitor-Zeile traegt die seq der Nachricht im Kopf; dieses Werkzeug holt darueber
// den vollen Text. Es geht auf die EIGENE Kanal-Route (nicht auf den Session-Verlauf).
test("getCollabMessage: GET auf die Kanal-Route mit der seq, und die Antwort ist die Nachricht", async () => {
  const mock = installFetchMock(() =>
    Promise.resolve({
      ok: true, status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({ message: { seq: 12, text: "der ganze Text", attachment_id: null } }),
    })
  );
  try {
    const msg = await collab.getCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", 12);
    assert.equal(msg.text, "der ganze Text");
    assert.match(mock.calls[0].url, /\/v1\/collabs\/7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c\/messages\/12$/);
  } finally { mock.restore(); }
});

test("getCollabMessage: eine 404 wird als Satz weitergereicht, nicht als leere Nachricht", async () => {
  const mock = installFetchMock(() =>
    Promise.resolve({
      ok: false, status: 404,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ error: "message unknown" }),
    })
  );
  try {
    await assert.rejects(
      () => collab.getCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", 99),
      (err) => {
        assert.match(err.message, /404/);
        assert.match(err.message, /message unknown/);
        return true;
      }
    );
  } finally { mock.restore(); }
});

test("getCollabMessage: eine unbrauchbare seq geht gar nicht erst auf die Leitung", async () => {
  const mock = installFetchMock(() => Promise.resolve({ ok: true, status: 200 }));
  try {
    for (const bad of [0, -1, 1.5, "7", null, undefined]) {
      await assert.rejects(() => collab.getCollabMessage("c-1", bad), /positive Ganzzahl/);
    }
    assert.equal(mock.calls.length, 0, "kein Request fuer eine seq, die keine ist");
  } finally { mock.restore(); }
});

test("collabEventsUrl: der Kanal hat seinen eigenen SSE-Pfad -- MIT der eigenen Session", () => {
  // WI 11600876: ohne `session` ist der Strom ein PERSONEN-Strom und bekommt auch gezielte Zeilen.
  assert.equal(
    collab.collabEventsUrl("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c"),
    `${config.relayUrl}/v1/collabs/7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c/events?session=${encodeURIComponent(config.sessionId)}`
  );
});

test("normaliseRecipients: nur Zeichenketten, getrimmt, hoechstens 50", () => {
  assert.deepEqual(collab.normaliseRecipients([" s-1 ", 3, "", null]), ["s-1"]);
  assert.deepEqual(collab.normaliseRecipients("s-1"), []);
  assert.equal(collab.normaliseRecipients(Array.from({ length: 80 }, (_, i) => `s-${i}`)).length, 50);
});

test("sendCollabMessage: die Zustellung faehrt nur mit, wenn sie gezielt ist", async () => {
  const mock = installFetchMock(() => jsonResponse({ message: { seq: 5 } }, 201));
  try {
    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "an alle");
    const broadcast = JSON.parse(mock.calls[0].init.body);
    assert.equal("delivery" in broadcast, false);
    assert.equal("recipients" in broadcast, false);

    await collab.sendCollabMessage("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c", "nur an tim", null, false, null, {
      delivery: "targeted", recipients: [" s-tim ", "00mk1234"],
    });
    const targeted = JSON.parse(mock.calls[1].init.body);
    assert.equal(targeted.delivery, "targeted");
    assert.deepEqual(targeted.recipients, ["s-tim", "00mk1234"]);
    // `targets` bleibt die Bedeutung und wird nicht zur Zustellung umgedeutet.
    assert.equal("targets" in targeted, false);
  } finally { mock.restore(); }
});

// ── Beitreten, Ablehnen, Abkoppeln ────────────────────────────────────────────────────────────
// Das Annehmen geht NUR von der Sitzung selbst: der Relay prueft, dass die session_id dem Aufrufer
// gehoert (relay/server.js::ownedSession), und niemand sonst kennt die Claude-Code-Session-ID.
test("acceptCollab: schickt die EIGENE session_id mit", async () => {
  const mock = installFetchMock(() => jsonResponse({ me: { status: "joined" } }, 200));
  try {
    await collab.acceptCollab("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c");
    const body = JSON.parse(mock.calls[0].init.body);
    assert.equal(body.session_id, config.sessionId);
    assert.match(mock.calls[0].url, /\/v1\/collabs\/7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c\/accept$/);
  } finally { mock.restore(); }
});

/** A throwaway repository; `remote` makes it look like a clone of that origin. */
async function tempRepo(remote = null) {
  const dir = mkdtempSync(join(tmpdir(), "kwcollab-accept-"));
  await gitText(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "a.txt"), "a\n");
  await gitText(dir, ["add", "-A"]);
  await gitText(dir, ["-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "base"]);
  if (remote) await gitText(dir, ["remote", "add", "origin", remote]);
  return dir;
}

test("acceptCollab: the agent names the repository it works in", async () => {
  const dir = await tempRepo("https://git.example.com/team/alpha.git");
  const mock = installFetchMock(() => jsonResponse({ me: { status: "joined" } }, 200));
  try {
    await collab.acceptCollab("c-1", { cwd: dir });
    const body = JSON.parse(mock.calls[0].init.body);
    // repoKey form: host/path, no scheme, no `.git` -- two clone spellings are one repository.
    assert.equal(body.repo, "git.example.com/team/alpha");
    assert.equal(body.branch, "main");
  } finally { mock.restore(); rmSync(dir, { recursive: true, force: true }); }
});

test("acceptCollab: without a git repository or an origin both fields are absent -- the join never fails for it", async () => {
  const plain = mkdtempSync(join(tmpdir(), "kwcollab-plain-"));
  const noOrigin = await tempRepo();
  const mock = installFetchMock(() => jsonResponse({ me: { status: "joined" } }, 200));
  try {
    await collab.acceptCollab("c-1", { cwd: plain });
    let body = JSON.parse(mock.calls[0].init.body);
    assert.equal("repo" in body, false);
    assert.equal("branch" in body, false);
    assert.equal(body.session_id, config.sessionId, "the join itself still goes out");

    await collab.acceptCollab("c-1", { cwd: noOrigin });
    body = JSON.parse(mock.calls[1].init.body);
    assert.equal("repo" in body, false);
    assert.equal("branch" in body, false);
  } finally {
    mock.restore();
    rmSync(plain, { recursive: true, force: true });
    rmSync(noOrigin, { recursive: true, force: true });
  }
});

test("memberHasSession: agents first, then sessions, then the old single column", () => {
  const member = {
    subject: "u-mara",
    session_id: "s-last",
    sessions: [{ session_id: "s-old" }],
    agents: [{ session_id: "s-agent" }],
  };
  assert.equal(collab.memberHasSession(member, "s-agent"), true);
  assert.equal(collab.memberHasSession(member, "s-old"), false, "agents wins when present");
  assert.equal(collab.memberHasSession(member, "s-last"), false);
  assert.equal(collab.memberHasSession({ subject: "u", sessions: [{ session_id: "s-old" }] }, "s-old"), true);
  assert.equal(collab.memberHasSession({ subject: "u", session_id: "s-last" }, "s-last"), true);
});

test("codeEntryFor: this address, never the sibling of the same person", () => {
  const entries = [
    { subject: "me", session_id: "s-1", mandate: { wake: false } },
    { subject: "me", session_id: "s-2", mandate: { wake: true } },
  ];
  assert.equal(collab.codeEntryFor(entries, "me", "s-1").mandate.wake, false);
  assert.equal(collab.codeEntryFor(entries, "me", "s-2").mandate.wake, true);
  assert.equal(collab.codeEntryFor(entries, "me", "s-unknown"), null, "no fallback to the sibling");
});

test("acceptCollab: ein fehlendes Sichtrecht kommt als Satz zurueck, nicht als leerer Erfolg", async () => {
  const mock = installFetchMock(() => jsonResponse({ error: "you cannot see this workitem" }, 403));
  try {
    await assert.rejects(() => collab.acceptCollab("c-1"), /you cannot see this workitem/);
  } finally { mock.restore(); }
});

test("declineCollab: POST ohne Rumpf auf die decline-Route", async () => {
  const mock = installFetchMock(() => jsonResponse({ declined: true }, 200));
  try {
    await collab.declineCollab("7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c");
    assert.equal(mock.calls[0].init.method, "POST");
    assert.match(mock.calls[0].url, /\/decline$/);
  } finally { mock.restore(); }
});

test("leaveCollab: die ADRESSE geht, nicht die ganze Person -- ohne Zusammenfassung kein summary-Feld", async () => {
  const mock = installFetchMock(() => jsonResponse({ left: true }, 200));
  try {
    await collab.leaveCollab("c-1");
    // The session id rides along since WI 11551159: the relay drops that address and leaves the
    // person (and a second box of theirs) in the channel.
    assert.equal(JSON.parse(mock.calls[0].init.body).session_id, config.sessionId);
    assert.equal(JSON.parse(mock.calls[0].init.body).summary, undefined);
    await collab.leaveCollab("c-1", "Befund steht im Workitem.");
    assert.equal(JSON.parse(mock.calls[1].init.body).summary, "Befund steht im Workitem.");
  } finally { mock.restore(); }
});

test("config.collab: die gestartete Sitzung kennt ihr Ziel, eine andere nicht", async () => {
  // Der Launcher/die Oberflaeche setzt KWOS_COLLAB nur, wenn die Sitzung AUS einer Einladung
  // entsteht -- der Wert ist damit die eine Angabe, aus der der Beitritt beim Start folgt.
  const { config: fresh } = await import("../server/config.js");
  assert.equal(fresh.collab, null, "ohne KWOS_COLLAB kein Ziel");
});

test("der Monitor-Timer haelt den Prozess nicht am Leben (Review-Fund Kai, 2026-10-16)", async () => {
  // Ein Timer, der NICHT `unref`'t ist, haelt den Prozess nach dem Ende der Sitzung am Leben -- das
  // offene stdin haelt ihn schon, solange die Sitzung laeuft, also entscheidet der Timer nur noch,
  // was danach passiert. Der Verwaiste fragt dann weiter alle 15 s beim Relay nach den Kanaelen
  // einer Sitzung, in der niemand mehr ist. Am Schwester-Timer in `index.js` gemessen: 47 ms bis
  // zum Prozessende mit unref, ohne ihn noch nach 10 s am Leben.
  //
  // Als QUELLTEXT-Pruefung, weil ein laufender Timer in einem Test nicht zu beobachten ist. Die
  // Zusicherung ist genau: jeder lange Timer dieses Prozesses ist unref't.
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../server/collab-listen.js", import.meta.url), "utf8");
  assert.match(src, /watch\.unref\(\)/, "der Nachlauf-Timer (refreshSessionId) muss unref't sein");
  assert.match(src, /pollTimer\.unref\(\)/, "der Abfragetakt muss unref't sein");
});

test("nach einem Session-Wechsel nimmt der Monitor seine Kanaele neu an", async () => {
  // `/clear` und `--resume` geben eine neue Session-ID aus; die Mitgliedszeile im Relay nennt aber
  // die ALTE, und `myJoinedCollabs` filtert genau darauf -- ohne neues accept ist der Kanal fuer den
  // Client weg (jedes Werkzeug verweigert, der Monitor laesst seine Stroeme fallen). Review-Fund
  // Kai 2026-10-16; die Relay-Haelfte (das zweite accept BEWEGT die Zeile) liegt im LiteLLM-Repo.
  //
  // Als QUELLTEXT-Pruefung, wie die Timer-Zusicherung darueber: der Nachlauf ist nur mit einem
  // echten Marker-Wechsel und einem Relay zu beobachten. Geprueft wird die REIHENFOLGE, denn genau
  // daran haengt die Wirkung -- `closeAll()` leert die Liste, aus der die IDs kommen.
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../server/collab-listen.js", import.meta.url), "utf8");
  // Die Bedingung ist seit 2026-10-19 (WI 11506447) der EIGENE letzte Stand und nicht mehr das
  // "changed" der gemeinsamen Antwort: Relay- und Kanal-Pfad laufen im selben Prozess und lesen
  // denselben Marker, also bekaeme der zweite "nichts geaendert" zu hoeren, waehrend sein Strom noch
  // auf der alten ID sitzt -- und mit ihm verloere er das erneute accept unten.
  const start = src.indexOf("if (config.sessionId === boundId) return;");
  assert.ok(start > 0, "der Nachlauf-Zweig ist nicht mehr auffindbar -- dann prueft dieser Fall nichts");
  assert.match(src, /let boundId = config\.sessionId;/,
    "der eigene letzte Stand muss VOR dem Timer stehen");
  const tail = src.slice(start, src.indexOf("}, config.sessionIdCheckMs)"));
  const capture = tail.indexOf("const was = ");
  const close = tail.indexOf("closeAll()");
  // The re-accept names the id this process HAD (`replaces`): the relay moves that agent's code
  // state to the new id and removes the old row instead of keeping a ghost agent.
  const accept = tail.indexOf("collab.acceptCollab(id, { replaces: replaced })");
  assert.ok(capture > 0 && close > capture, "die Kanal-IDs muessen VOR closeAll() gemerkt werden");
  assert.ok(accept > close, "das erneute accept gehoert hinter closeAll()");
  assert.ok(tail.indexOf("const replaced = boundId;") < tail.indexOf("boundId = config.sessionId;"),
    "die alte ID muss gemerkt werden, BEVOR boundId ueberschrieben wird");
  // Und nur die eigenen Kanaele: niemals "alles, wo mein Login drin ist" (ein zweites Fenster kann
  // im selben Kanal sein -- ein accept von hier zoege ihm die Mitgliedschaft weg).
  assert.match(tail, /for \(const id of was\)/, "erneut angenommen wird nur, was dieser Monitor offen hatte");
  // Die Menge muss aber vollstaendig sein: `open` allein verpasst den Kanal, der gerade erst
  // beigetreten ist und dessen Strom noch nicht steht (der Poll oeffnet ihn erst im naechsten Takt).
  // Ein /clear in diesem Fenster haette den Kanal still verloren -- nach dem Wechsel nennt die
  // Mitgliedszeile die alte ID, also findet der naechste Poll gar keinen Kanal mehr.
  assert.match(tail, /const was = \[\.\.\.new Set\(\[\.\.\.open\.keys\(\), \.\.\.lastJoined\]\)\]/,
    "die Menge muss die offenen Stroeme UND die zuletzt gemeldeten Kanaele umfassen");
  // Kein Sammel-accept: der Aufruf (nicht das Wort -- der Kommentar nennt die Funktion) darf hier
  // nicht stehen.
  assert.ok(!/collab\.myJoinedCollabs\(/.test(tail), "kein Sammel-accept ueber alle Kanaele des Logins");
});

// ── NUR EINE REMOTE-SITZUNG BEKOMMT DIE REMOTE-WERKZEUGE ──────────────────────────────────────
// Befund 2026-10-19 (Luca): das Plugin haengt an JEDER Sitzung, also auch ohne --kwremote -- und
// `ask_remote` fragte dann per Push und blockierte bis zu 9,5
// Minuten, waehrend der Mensch am Terminal sass und die PWA gar nicht offen hatte. Ein Name in der
// Werkzeugliste ist ein Versprechen; dieses wird hier nicht mehr gegeben (und die Handlung darunter
// ebenfalls abgewiesen).
test("remoteActive: KWOS_REMOTE gewinnt, das Approval-Token ist der Rueckfall", async () => {
  const { remoteActive } = await import("../server/index.js");
  for (const v of ["1", "true", "yes", "YES", " 1 "]) {
    assert.equal(remoteActive({ KWOS_REMOTE: v }), true, JSON.stringify(v));
  }
  // Ein Launcher, der aelter ist als KWOS_REMOTE, setzt nur das Token -- eine ECHTE Remote-Sitzung
  // darf ihr Werkzeug nicht durch dieses Update verlieren.
  assert.equal(remoteActive({ KWOS_APPROVAL_TOKEN: "tok" }), true);
  for (const env of [{}, { KWOS_REMOTE: "" }, { KWOS_REMOTE: "0" }, { KWOS_REMOTE: "no" },
    { KWOS_APPROVAL_TOKEN: "" }, { KWOS_APPROVAL_TOKEN: "   " }]) {
    assert.equal(remoteActive(env), false, JSON.stringify(env));
  }
});

test("visibleTools: ask_remote steht NUR in einer Remote-Sitzung in der Liste", async () => {
  const { visibleTools } = await import("../server/index.js");
  const names = (env) => visibleTools(env).map((t) => t.name);
  assert.ok(!names({}).includes("ask_remote"),
    "nicht remote: ask_remote darf nicht angeboten werden");
  assert.ok(names({ KWOS_REMOTE: "1" }).includes("ask_remote"));
  assert.ok(names({ KWOS_APPROVAL_TOKEN: "tok" }).includes("ask_remote"));
  // Die Sperre trifft genau eines: die uebrigen Werkzeuge bleiben, wo sie waren. Der Kanal
  // braucht keinen Schalter mehr (WI 11535931) und steht deshalb auch hier in der Liste.
  assert.ok(names({}).includes("list_sessions"));
  assert.ok(names({}).includes("collab_status"), "der Kanal steht immer in der Liste");
});

test("handleToolCall: ask_remote wird auch dann abgewiesen, wenn jemand es nennt", async () => {
  const { handleToolCall } = await import("../server/index.js");
  // Der Prozess darf auf dem Testrechner keine Remote-Variable tragen -- sonst waere die Sitzung
  // zufaellig remote und die Abweisung bliebe aus.
  const saved = { ...process.env };
  try {
    delete process.env.KWOS_REMOTE;
    delete process.env.KWOS_APPROVAL_TOKEN;
    await assert.rejects(() => handleToolCall("ask_remote", { question: "x" }),
      /nur in einer Remote-Control-Sitzung/);
  } finally {
    for (const k of ["KWOS_REMOTE", "KWOS_APPROVAL_TOKEN"]) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
});

test("der Monitor lebt weiter, wenn kein Kanal offen ist (Regression: Exit 0 kurz nach dem Start)", async () => {
  // Gemessen 2026-10-19 (tgoebel, forkmann): der Kanal-Empfaenger beendete sich unmittelbar nach
  // dem Start mit Exit 0 und ohne eine Zeile -- beide Timer waren `unref()`-t, ein offener
  // SSE-Strom war noch nicht da, und ein haengendes Promise haelt Node nicht am Leben. Die
  // Harness-Ankuendigung stand damit fuer einen Prozess, der schon tot war.
  // Geprueft wird die ECHTE Einstiegsdatei aus monitors/monitors.json, als Prozess: die Datei,
  // die die Sitzung bekommt -- nicht ein nachgebautes Modul.
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("..", import.meta.url));
  const child = spawn(process.execPath, ["server/monitor.js"], {
    cwd: root,
    env: {
      ...process.env,
      CLAUDE_CODE_SESSION_ID: "s-live-test",   // Session-ID ohne Marker-Datei
      KWOS_RELAY_URL: "http://127.0.0.1:9",    // kein Relay: der Poll scheitert sofort
      KWOS_COLLAB_POLL_MS: "60000",            // und pollt dann nicht im Sekundentakt
    },
    // stdin als OFFENE Pipe: genau so startet der Harness den Monitor, und genau das ist der
    // Anker, an dem der Prozess haengt (s. collab-listen.js). Mit "ignore" waere stdin sofort am
    // Ende -- der Test wuerde dann die Attrappe pruefen statt die Sitzung.
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (b) => { out += String(b); });
  child.stderr.on("data", (b) => { out += String(b); });
  try {
    // Ohne die Reparatur endet der Prozess in Millisekunden; 1,5 s sind reichlich Luft.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(child.exitCode, null,
      `der Monitor ist beendet (Exit ${child.exitCode}): ${out.slice(-400)}`);
  } finally {
    child.kill("SIGTERM");
  }
});

// ── Die Kanal-Werkzeuge brauchen keinen Freigabeschalter (WI 11535931) ───────────────────────
//
// Bis 2026-10-23 hing die Werkzeugliste an `collabReleased`: ohne `KWOS_COLLAB_CANARY` stand kein
// `collab_*`-Name darin, und `handleToolCall` wies den Aufruf ab. Mit dem Client-Gate ist auch
// das hier weg -- die Zusicherung ist jetzt die Gegenrichtung: die Werkzeuge sind IMMER da, ohne
// Environment, und der Aufruf erreicht den Relay.
test("visibleTools: die collab_*-Werkzeuge stehen ohne jeden Schalter in der Liste", async () => {
  const { TOOLS, visibleTools } = await import("../server/index.js");
  const names = (tools) => tools.map((t) => t.name);
  const collabNames = names(TOOLS).filter((n) => n.startsWith("collab_"));
  assert.ok(collabNames.length > 0, "Vorbedingung: TOOLS enthaelt die Kanal-Werkzeuge");

  for (const env of [{}, { KWOS_REMOTE: "1" }]) {
    const shown = names(visibleTools(env));
    // ALLE Kanal-Werkzeuge. `ask_remote` haengt weiter an seinem ZWEITEN Gate (Remote Control,
    // s. die Pruefung oben); diese Zusicherung gilt allein dem Kanal.
    assert.deepEqual(
      shown.filter((n) => n.startsWith("collab_")).sort(),
      collabNames.slice().sort(),
      JSON.stringify(env)
    );
    // Die Relay-Werkzeuge bleiben unberuehrt -- das ist der Sinn dieses Plugins in der Flotte.
    assert.ok(shown.includes("list_sessions"), "Relay-Werkzeuge duerfen nicht mitverschwinden");
  }
});

test("handleToolCall: ein collab_*-Aufruf erreicht den Relay ohne Freigabeschalter", async () => {
  const { handleToolCall } = await import("../server/index.js");
  // Kein `KWOS_COLLAB_CANARY` noetig: der Aufruf geht hinaus. Die leere Kanalliste ist die
  // harmloseste echte Antwort des Relays.
  const mock = installFetchMock(() => jsonResponse({ collabs: [] }));
  try {
    const out = await handleToolCall("collab_status", {});
    assert.match(out.content[0].text, /keinem Collab/);
    assert.ok(mock.calls.length > 0, "der Relay muss gefragt worden sein");
  } finally {
    mock.restore();
  }
});

test("collab_status nennt, wer zuhört -- und ob diese Sitzung selbst empfängt (WI 11569154)", async () => {
  // Der Feldbericht konnte die eine Frage nicht beantworten: "beide joined" und trotzdem kam
  // nichts an. Der Relay liefert seit dem Fix `connected` je Mitglied und je Agent; die Antwort
  // des Werkzeugs muss es tragen, sonst bleibt die Frage wieder offen.
  const { handleToolCall } = await import("../server/index.js");
  const members = [
    {
      subject: "u-me", display_name: "Ich", role: "maintainer", status: "joined", connected: true,
      agents: [{ session_id: "sess-self", connected: true }],
    },
    {
      subject: "u-other", display_name: "Andere", role: "member", status: "joined", connected: false,
      agents: [{ session_id: "s-other", connected: false }],
    },
  ];
  const mock = installFetchMock((url) => {
    if (/\/v1\/collabs\/[^/?#]+$/.test(url)) return jsonResponse({ members, subjects: [], leases: [] });
    return jsonResponse({
      collabs: [{
        collab_id: "c-clock", workitem: "11569154", title: "Kanal", my_status: "joined",
        paused: false, members,
      }],
    });
  });
  try {
    const out = await handleToolCall("collab_status", {});
    const [row] = JSON.parse(out.content[0].text);
    assert.equal(row.receiving, true, "diese Sitzung hört (ihr Agent ist verbunden)");
    const me = row.participants.find((p) => p.subject === "u-me");
    const other = row.participants.find((p) => p.subject === "u-other");
    assert.equal(me.connected, true);
    assert.equal(other.connected, false, "die andere Seite ist Mitglied, hört aber nicht");
    assert.equal(other.agents[0].connected, false);
  } finally {
    mock.restore();
  }
});

test("collab_status: ein Relay ohne das Feld macht niemanden offline", async () => {
  // `null` heisst "der Relay hat es nicht gesagt" -- eine aeltere Fassung darf nicht so aussehen,
  // als waere der ganze Kanal taub.
  const { handleToolCall } = await import("../server/index.js");
  const members = [{ subject: "u-me", role: "maintainer", status: "joined", agents: [{ session_id: "sess-self" }] }];
  const mock = installFetchMock((url) => {
    if (/\/v1\/collabs\/[^/?#]+$/.test(url)) return jsonResponse({ members, subjects: [], leases: [] });
    return jsonResponse({
      collabs: [{ collab_id: "c-old", workitem: "11569154", my_status: "joined", paused: false, members }],
    });
  });
  try {
    const out = await handleToolCall("collab_status", {});
    const [row] = JSON.parse(out.content[0].text);
    assert.equal(row.receiving, null);
    assert.equal(row.participants[0].connected, null);
    assert.equal(row.participants[0].agents[0].connected, null);
  } finally {
    mock.restore();
  }
});

// ── Einladen über das Werkzeug (WI 11553520) ────────────────────────────────────────────────

test("resolveInvitee: ein Login gewinnt, ein Name muss als Wortmenge exakt passen", () => {
  const people = [
    { login: "u-0001", name: "Alex Beispiel" },
    { login: "u-0002", name: "Alex Beispiel-Klein" },
    { login: "u-0003", name: "Nora Muster" },
    { login: "u-0004", name: "Nora Munster" },
  ];
  // Der Login ist die Identitaet -- exakt, Gross/Klein egal.
  assert.equal(collab.resolveInvitee(people, "U-0001").chosen?.name, "Alex Beispiel");
  // "Beispiel, Alex" ist dieselbe Person, "Beispiel-Klein" eine andere.
  assert.equal(collab.resolveInvitee(people, "Beispiel, Alex").chosen?.login, "u-0001");
  // KEIN stilles Zusammenlegen zweier verschiedener Nachnamen: der tolerante Umlaut-Fold gehoert in die Vorschlagsliste, nicht
  // in die Entscheidung. Sonst laedt jemand die falsche Person ein.
  assert.equal(collab.resolveInvitee(people, "Nora Muster").chosen?.login, "u-0003");
  assert.equal(collab.resolveInvitee(people, "Nora Munster").chosen?.login, "u-0004");
  // Mehrdeutig bleibt mehrdeutig -- mit beiden Kandidaten, nicht mit "der ersten Zeile".
  const two = collab.resolveInvitee(
    [...people, { login: "u-0009", name: "Alex Beispiel" }], "Alex Beispiel");
  assert.equal(two.chosen, null);
  assert.ok(two.matches.length >= 2);
});

test("resolveInvitee: ein Tippfehler nennt die Kandidaten und waehlt niemanden", () => {
  const people = [{ login: "u-0001", name: "Alex Beispiel" }, { login: "u-0002", name: "Sam Vorlage" }];
  const miss = collab.resolveInvitee(people, "Alex Beisp");
  assert.equal(miss.chosen, null);
  assert.equal(miss.matches[0]?.login, "u-0001");
  const none = collab.resolveInvitee(people, "Zoe Zufall");
  assert.equal(none.chosen, null);
  assert.deepEqual(none.matches, []);
});

test("collab_invite laedt die aufgeloeste Person ein -- via claude, mit Notiz", async () => {
  const { handleToolCall } = await import("../server/index.js");
  const invited = [];
  const mock = installFetchMock((url, init) => {
    if (url.includes("/invites")) {
      invited.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      return jsonResponse({ invited: "u-0001" }, 201);
    }
    if (url.includes("/v1/people")) {
      return jsonResponse({ people: [{ login: "u-0001", name: "Alex Beispiel" }] });
    }
    if (url.includes("/v1/collabs")) return jsonResponse({ collabs: [collabRow()] });
    return jsonResponse({}, 404);
  });
  try {
    const out = await handleToolCall("collab_invite", { person: "Alex Beispiel", note: "kennt den Aufbau" });
    assert.match(out.content[0].text, /Alex Beispiel/);
    assert.match(out.content[0].text, /u-0001/);
    assert.equal(invited.length, 1);
    assert.match(invited[0].url, /\/v1\/collabs\/[^/]+\/invites$/);
    assert.equal(invited[0].body.subject, "u-0001");
    assert.equal(invited[0].body.note, "kennt den Aufbau");
    // Die Herkunft reist mit: der Kanal schreibt "(via claude)", der Push nennt die Hand.
    assert.equal(invited[0].body.via, "claude");
  } finally {
    mock.restore();
  }
});

test("collab_invite raet bei Mehrdeutigkeit nicht und laedt niemanden ein", async () => {
  const { handleToolCall } = await import("../server/index.js");
  let invites = 0;
  const mock = installFetchMock((url) => {
    if (url.includes("/invites")) { invites += 1; return jsonResponse({}, 201); }
    if (url.includes("/v1/people")) {
      return jsonResponse({ people: [
        { login: "u-0001", name: "Alex Beispiel" },
        { login: "u-0009", name: "Alex Beispiel" },
      ] });
    }
    if (url.includes("/v1/collabs")) return jsonResponse({ collabs: [collabRow()] });
    return jsonResponse({}, 404);
  });
  try {
    await assert.rejects(
      () => handleToolCall("collab_invite", { person: "Alex Beispiel" }),
      /Mehrere Personen passen/,
    );
    assert.equal(invites, 0, "keine Einladung bei Mehrdeutigkeit");
  } finally {
    mock.restore();
  }
});

test("collab_invite ohne Kanal nennt den Grund statt ins Leere zu greifen", async () => {
  const { handleToolCall } = await import("../server/index.js");
  const mock = installFetchMock(() => jsonResponse({ collabs: [] }));
  try {
    await assert.rejects(() => handleToolCall("collab_invite", { person: "Alex Beispiel" }), /keinem Collab/);
  } finally {
    mock.restore();
  }
});

// ── Öffnen (WI 11554174) ────────────────────────────────────────────────────────────────────

test("openCollab: das WORKITEM und die EIGENE session_id gehen hinaus, die Antwort nennt den Kanal", async () => {
  const posted = [];
  const mock = installFetchMock((url, init) => {
    posted.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    return jsonResponse({ collab: { collab_id: "c-neu", workitem: "11554174" }, members: [], subjects: [] }, 201);
  });
  try {
    const opened = await collab.openCollab({ workitem: "11554174", title: "Kanal aus dem Prompt", topic: "Wer baut was" });
    assert.deepEqual(opened, { collab_id: "c-neu", workitem: "11554174", existed: false });
    assert.equal(posted.length, 1);
    assert.match(posted[0].url, /\/v1\/collabs$/);
    assert.equal(posted[0].body.workitem, "11554174");
    // Die Konversation, die der Relay als EIGENE pruefen kann -- nicht irgendeine.
    assert.equal(posted[0].body.session_id, config.sessionId);
    assert.equal(posted[0].body.title, "Kanal aus dem Prompt");
    // Ein Thema ist ein SUBJECT, kein Kopffeld: es braucht keine Reservierung.
    assert.deepEqual(posted[0].body.subjects, [{ kind: "topic", ref: "Wer baut was" }]);
  } finally {
    mock.restore();
  }
});

test("openCollab: ein schon offener Kanal ist eine ANTWORT -- und die Sitzung tritt ihm bei", async () => {
  const seen = [];
  const mock = installFetchMock((url) => {
    seen.push(url.replace(/^https:\/\/[^/]+/, ""));
    if (url.endsWith("/v1/collabs")) {
      return jsonResponse({ error: "an open collab exists for this workitem", collab_id: "c-besteht" }, 409);
    }
    if (url.endsWith("/accept")) return jsonResponse({ joined: true }, 200);
    return jsonResponse({}, 404);
  });
  try {
    const opened = await collab.openCollab({ workitem: "11554174" });
    assert.deepEqual(opened, { collab_id: "c-besteht", workitem: "11554174", existed: true, joined: true });
    // Kein zweiter Kanal, aber ein Beitritt -- ohne ihn verweigert der Relay jeden Schreibvorgang.
    assert.deepEqual(seen, ["/v1/collabs", "/v1/collabs/c-besteht/accept"]);
  } finally {
    mock.restore();
  }
});

test("openCollab: steht der Kanal und die Sitzung ist nicht eingeladen, ist DAS die Antwort", async () => {
  const mock = installFetchMock((url) => {
    if (url.endsWith("/v1/collabs")) {
      return jsonResponse({ error: "an open collab exists for this workitem", collab_id: "c-fremd" }, 409);
    }
    return jsonResponse({ error: "not invited to this collab" }, 403);
  });
  try {
    const opened = await collab.openCollab({ workitem: "11554174" });
    assert.equal(opened.existed, true);
    assert.equal(opened.joined, false);
    assert.match(String(opened.joinError), /not invited to this collab/);
  } finally {
    mock.restore();
  }
});

test("collab_open: ein fremder Kanal wird nicht als eigener ausgegeben", async () => {
  const { handleToolCall } = await import("../server/index.js");
  const mock = installFetchMock((url) => {
    if (url.endsWith("/v1/collabs")) {
      return jsonResponse({ error: "an open collab exists for this workitem", collab_id: "c-fremd" }, 409);
    }
    return jsonResponse({ error: "not invited to this collab" }, 403);
  });
  try {
    const out = await handleToolCall("collab_open", { workitem: "11554174" });
    const text = out.content[0].text;
    assert.match(text, /c-fremd/, "die Kennung des stehenden Kanals gehoert in die Antwort");
    assert.match(text, /NICHT dabei/, "ohne Mitgliedschaft ist 'schreib dort weiter' falsch");
    assert.match(text, /not invited to this collab/, "der Grund des Relays wird genannt");
  } finally {
    mock.restore();
  }
});

test("openCollab: ein 403 bleibt ein Fehler mit dem Satz des Relays (kein stiller Erfolg)", async () => {
  const mock = installFetchMock(() => jsonResponse({ error: "session_id not owned by caller" }, 403));
  try {
    await assert.rejects(
      () => collab.openCollab({ workitem: "11554174" }),
      /403.*session_id not owned by caller/s,
    );
  } finally {
    mock.restore();
  }
});

test("collab_open: oeffnen und einladen sind EIN Zug -- und das Workitem kommt aus der Sitzung", async () => {
  const { handleToolCall } = await import("../server/index.js");
  // Same module, same import time as the code under test -- see the derived expectation below.
  const { config } = await import("../server/config.js");
  const seen = [];
  const mock = installFetchMock((url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    seen.push({ url, body });
    if (url.endsWith("/v1/collabs")) return jsonResponse({ collab: { collab_id: "c-neu" } }, 201);
    if (url.includes("/v1/people")) return jsonResponse({ people: [{ login: "u-0001", name: "Alex Beispiel" }] });
    if (url.includes("/invites")) return jsonResponse({ invited: "u-0001" }, 201);
    return jsonResponse({}, 404);
  });
  try {
    const out = await handleToolCall("collab_open", {
      workitem: "11554174",
      person: "Alex Beispiel",
      note: "kennt den Aufbau",
    });
    assert.match(out.content[0].text, /c-neu/);
    assert.match(out.content[0].text, /Alex Beispiel/);
    assert.match(out.content[0].text, /u-0001/);
    assert.deepEqual(seen.map((c) => c.url.replace(/^https:\/\/[^/]+/, "")), [
      "/v1/collabs",
      // The workitem narrows the search to people who can ACCEPT the invitation (WI 11569154):
      // the team roster offered colleagues whose access nobody had checked.
      //
      // FROM THE SESSION, AND THAT IS THE PROBLEM (fixed 2026-10-28): `config.workitem` is read
      // from `KWOS_WORKITEM` ONCE, when the module is imported -- so this expectation used to be
      // whatever workitem the machine running the suite happened to be bound to. It was green on
      // the author's machine (his session) and red on every other one, including CI, where the
      // variable is absent and the ARGUMENT wins. Derived here from the same source the code uses.
      `/v1/people?q=Alex%20Beispiel&workitem=${config.workitem ?? "11554174"}`,
      "/v1/collabs/c-neu/invites",
    ]);
    assert.equal(seen[2].body.subject, "u-0001");
    assert.equal(seen[2].body.note, "kennt den Aufbau");
    assert.equal(seen[2].body.via, "claude");
  } finally {
    mock.restore();
  }
});

test("collab_open nimmt nur eine Workitem-NUMMER an -- kein geratener Name", async () => {
  // Review of WI 11554174: `args.workitem` ging durch, wie es getippt war, und der Relay prueft nur
  // die Zeichenklasse. Eine falsch gelesene Nummer legte dann einen echten Kanal auf einem Workitem
  // an, das niemand gemeint hat.
  const { handleToolCall } = await import("../server/index.js");
  const mock = installFetchMock(() => jsonResponse({}, 500));
  try {
    await assert.rejects(
      () => handleToolCall("collab_open", { workitem: "11554x74" }),
      /keine Workitem-Nummer/,
    );
    assert.equal(mock.calls.length, 0, "kein Aufruf mit einem Workitem, das keine Nummer ist");
  } finally {
    mock.restore();
  }
});

test("openCollab verweigert eine lokal ERFUNDENE Sitzungskennung", async () => {
  // Review of WI 11554174: ohne Marker, ohne CLAUDE_CODE_SESSION_ID erfindet config.js eine uuid,
  // und der Relay nimmt sie als Adresse -- der Kanal gehoerte einer Sitzung, die es nie gibt, und
  // dieser Prozess waere nach der ersten echten Kennung nicht mehr drin.
  const before = config.sessionIdGenerated;
  config.sessionIdGenerated = true;
  const mock = installFetchMock(() => jsonResponse({}, 500));
  try {
    await assert.rejects(
      () => collab.openCollab({ workitem: "11554174" }),
      /keine echte Claude-Code-Kennung/,
    );
    assert.equal(mock.calls.length, 0, "ohne echte Kennung geht keine Anfrage hinaus");
  } finally {
    config.sessionIdGenerated = before;
    mock.restore();
  }
});

test("collab_open: ohne Workitem wird GEFRAGT statt geraten", async () => {
  const { handleToolCall } = await import("../server/index.js");
  const before = config.workitem;
  config.workitem = null;
  const mock = installFetchMock(() => jsonResponse({}, 500));
  try {
    await assert.rejects(() => handleToolCall("collab_open", {}), /Welches Workitem/);
    assert.equal(mock.calls.length, 0, "ohne Workitem geht keine Anfrage an den Relay");
  } finally {
    config.workitem = before;
    mock.restore();
  }
});

test("collab_open: eine gescheiterte Einladung nimmt die gute Nachricht nicht mit", async () => {
  const { handleToolCall } = await import("../server/index.js");
  const mock = installFetchMock((url) => {
    if (url.endsWith("/v1/collabs")) return jsonResponse({ collab: { collab_id: "c-neu" } }, 201);
    if (url.includes("/v1/people")) return jsonResponse({ people: [] });
    return jsonResponse({}, 404);
  });
  try {
    const out = await handleToolCall("collab_open", { workitem: "11554174", person: "Zoe Zufall" });
    // Der Kanal STEHT -- das muss dastehen, sonst oeffnet der Mensch ihn ein zweites Mal.
    assert.match(out.content[0].text, /c-neu/);
    assert.match(out.content[0].text, /ging NICHT hinaus/);
    assert.match(out.content[0].text, /Niemand passt zu "Zoe Zufall"/);
  } finally {
    mock.restore();
  }
});
