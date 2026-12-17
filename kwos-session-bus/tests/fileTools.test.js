// The channel's shared files (WI 11701161) -- list metadata, download to a path, publish safely.
//
// The relay routes are mocked at fetch; everything below is the client's own behaviour: no bytes
// in a tool result, no download into the project tree, no publish from outside the worktree, and
// the file's content checked against the announced sha256 and size.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { installFetchMock } from "./helpers/fetch-mock.js";

process.env.KWOS_XID_ACCESS_TOKEN = "test-token";
process.env.KWOS_CLIENT_ID = "test-client";
const { TOOLS, handleToolCall } = await import("../server/index.js");
const { config } = await import("../server/config.js");
config.sessionId = "sess-self";

const COLLAB = "7f3a1b2c-9d4e-4f5a-8b6c-7d8e9f0a1b2c";
const FILE = "11111111-1111-4111-8111-111111111111";
const VERSION = "22222222-2222-4222-8222-222222222222";
const UPLOAD = "33333333-3333-4333-8333-333333333333";

const jsonResponse = (body, status = 200) =>
  Promise.resolve({
    ok: status < 400,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "application/json" : null) },
    text: async () => JSON.stringify(body),
    json: async () => body,
  });

const bytesResponse = (bytes, mimeType = "application/octet-stream") =>
  Promise.resolve({
    ok: true,
    status: 200,
    headers: {
      get: (name) => {
        const n = String(name).toLowerCase();
        if (n === "content-type") return mimeType;
        if (n === "content-disposition") return 'attachment; filename="datei"';
        return null;
      },
    },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });

const collabResponse = () =>
  jsonResponse({
    collabs: [{
      collab_id: COLLAB,
      workitem: "11701161",
      title: "Shared files",
      my_status: "joined",
      my_role: "member",
      members: [{ subject: "u-me", display_name: "Me", status: "joined", session_id: config.sessionId }],
    }],
  });

const fileRow = (over = {}) => ({
  file_id: FILE,
  name: "bericht.md",
  kind: "document",
  state: "active",
  source: "upload",
  created_by: "u-me",
  created_at: "2026-12-05T10:00:00Z",
  updated_at: "2026-12-05T10:05:00Z",
  version_count: 2,
  head_version: {
    version_id: VERSION,
    version_no: 2,
    mime_type: "text/markdown",
    size_bytes: 11,
    sha256: "a".repeat(64),
    author_subject: "u-me",
    author_session: "sess-self",
    created_at: "2026-12-05T10:05:00Z",
  },
  ...over,
});

test("TOOLS offers the three file tools and collab_send carries up to 20 version refs", () => {
  const names = TOOLS.map((t) => t.name);
  for (const name of ["collab_files", "collab_file_get", "collab_file_publish"]) {
    assert.ok(names.includes(name), `${name} fehlt in TOOLS`);
  }
  const send = TOOLS.find((t) => t.name === "collab_send");
  assert.equal(send.inputSchema.properties.file_version_ids.type, "array");
  assert.equal(send.inputSchema.properties.file_version_ids.maxItems, 20);
  assert.match(send.description, /file_version_ids/);
});

test("collab_files lists metadata only -- no bytes route is called", async () => {
  const mock = installFetchMock((url) => {
    const u = String(url);
    if (u.endsWith("/v1/collabs")) return collabResponse();
    if (u.includes(`/v1/collabs/${COLLAB}/files?`)) {
      assert.match(u, /q=bericht/);
      assert.match(u, /kind=document/);
      assert.match(u, /limit=5/);
      return jsonResponse({ files: [fileRow()], next_before: "2026-12-05T10:00:00Z" });
    }
    return jsonResponse({ error: `unexpected ${u}` }, 500);
  });
  try {
    const out = await handleToolCall("collab_files", { query: "bericht", kind: "document", limit: 5 });
    const text = String(out.content[0].text);
    assert.match(text, /bericht\.md/);
    assert.match(text, new RegExp(`file_id=${FILE}`));
    assert.match(text, new RegExp(`head_version_id=${VERSION}`));
    assert.match(text, /v2/);
    assert.match(text, /Weitere Seite/);
    assert.equal(mock.calls.filter((c) => c.url.includes("/bytes")).length, 0);
  } finally {
    mock.restore();
  }
});

test("collab_file_get writes one version to the private cache and returns no base64", async () => {
  const bytes = Buffer.from("Hallo Kanal, das ist eine Datei.");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const cache = mkdtempSync(join(tmpdir(), "kwos-collab-files-"));
  process.env.KWOS_COLLAB_FILES_DIR = cache;
  const mock = installFetchMock((url) => {
    const u = String(url);
    if (u.endsWith("/v1/collabs")) return collabResponse();
    if (u.includes(`/v1/collabs/${COLLAB}/files/${FILE}/versions/${VERSION}/bytes`)) {
      return bytesResponse(bytes, "text/markdown");
    }
    if (u.endsWith(`/v1/collabs/${COLLAB}/files/${FILE}`)) {
      return jsonResponse({
        file: fileRow(),
        versions: [{
          version_id: VERSION,
          version_no: 2,
          base_version_id: null,
          mime_type: "text/markdown",
          size_bytes: bytes.length,
          sha256: sha,
          author_subject: "u-me",
          author_session: "sess-self",
          note: null,
          created_at: "2026-12-05T10:05:00Z",
        }],
      });
    }
    return jsonResponse({ error: `unexpected ${u}` }, 500);
  });
  try {
    const out = await handleToolCall("collab_file_get", { file_id: FILE, file_version_id: VERSION });
    const text = String(out.content[0].text);
    const got = JSON.parse(text);
    assert.equal(got.name, "bericht.md");
    assert.equal(got.version_no, 2);
    assert.equal(got.mime_type, "text/markdown");
    assert.equal(got.sha256, sha);
    assert.equal(got.size_bytes, bytes.length);
    assert.ok(got.path.startsWith(cache), "path lies under the configured cache");
    assert.deepEqual(readFileSync(got.path), bytes);
    assert.ok(!text.includes(bytes.toString("base64")), "no base64 in the tool result");
    if (process.platform !== "win32") {
      // AC-COLLAB-FILE-025: the materialised reference copy is read-only.
      assert.equal(statSync(got.path).mode & 0o777, 0o400);
    }
  } finally {
    mock.restore();
    delete process.env.KWOS_COLLAB_FILES_DIR;
    rmSync(cache, { recursive: true, force: true });
  }
});

test("collab_file_get finds the file by its head version when file_id is absent", async () => {
  const bytes = Buffer.from("kurz");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const cache = mkdtempSync(join(tmpdir(), "kwos-collab-files-"));
  process.env.KWOS_COLLAB_FILES_DIR = cache;
  const mock = installFetchMock((url) => {
    const u = String(url);
    if (u.endsWith("/v1/collabs")) return collabResponse();
    if (u.includes(`/v1/collabs/${COLLAB}/files?`)) {
      return jsonResponse({ files: [fileRow({ head_version: { ...fileRow().head_version, sha256: sha, size_bytes: bytes.length } })] });
    }
    if (u.includes(`/files/${FILE}/versions/${VERSION}/bytes`)) return bytesResponse(bytes, "text/markdown");
    if (u.endsWith(`/files/${FILE}`)) {
      return jsonResponse({
        file: fileRow(),
        versions: [{ version_id: VERSION, version_no: 2, mime_type: "text/markdown", size_bytes: bytes.length, sha256: sha }],
      });
    }
    return jsonResponse({ error: `unexpected ${u}` }, 500);
  });
  try {
    const out = await handleToolCall("collab_file_get", { file_version_id: VERSION });
    assert.equal(JSON.parse(out.content[0].text).file_id, FILE);
  } finally {
    mock.restore();
    delete process.env.KWOS_COLLAB_FILES_DIR;
    rmSync(cache, { recursive: true, force: true });
  }
});

test("collab_file_publish sends metadata, raw bytes and commit for a file inside the worktree", async () => {
  const dir = mkdtempSync(join(process.cwd(), "tmp-filetools-"));
  const full = join(dir, "bericht.md");
  writeFileSync(full, "# Ergebnis\n");
  const bytes = readFileSync(full);
  const sha = createHash("sha256").update(bytes).digest("hex");
  let posted;
  let put;
  let committed;
  const mock = installFetchMock((url, init = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    if (u.endsWith("/v1/collabs")) return collabResponse();
    if (u.endsWith(`/v1/collabs/${COLLAB}/files`) && method === "POST") {
      posted = JSON.parse(init.body);
      return jsonResponse({ upload_id: UPLOAD }, 201);
    }
    if (u.includes(`/file-uploads/${UPLOAD}`) && method === "PUT") {
      put = Buffer.from(init.body);
      return jsonResponse({ stored: true, attachment_id: "att-1" });
    }
    if (u.includes(`/file-uploads/${UPLOAD}/commit`) && method === "POST") {
      committed = JSON.parse(init.body);
      return jsonResponse({
        file: { file_id: FILE, name: "bericht.md" },
        version: {
          version_id: VERSION, version_no: 1, sha256: sha, size_bytes: bytes.length, mime_type: "text/markdown",
        },
        message: null,
      }, 201);
    }
    return jsonResponse({ error: `unexpected ${method} ${u}` }, 500);
  });
  try {
    const out = await handleToolCall("collab_file_publish", {
      path: relative(process.cwd(), full),
      note: "erste Fassung",
    });
    const got = JSON.parse(out.content[0].text);
    assert.equal(got.file_id, FILE);
    assert.equal(got.file_version_id, VERSION);
    assert.equal(got.version_no, 1);
    assert.equal(got.sha256, sha);
    assert.equal(got.size_bytes, bytes.length);
    assert.equal(posted.name, "bericht.md");
    assert.equal(posted.mime_type, "text/markdown");
    assert.equal(posted.size_bytes, bytes.length);
    assert.equal(posted.sha256, sha);
    assert.equal(posted.author_kind, "claude");
    assert.equal(posted.session_id, "sess-self");
    assert.equal(posted.note, "erste Fassung");
    assert.deepEqual(put, bytes);
    assert.deepEqual(committed, { author_kind: "claude" });
  } finally {
    mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collab_file_publish refuses a path outside the session worktree without any network call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kwos-outside-"));
  const full = join(dir, "bericht.md");
  writeFileSync(full, "nicht meins");
  const mock = installFetchMock(() => jsonResponse({ error: "must not be called" }, 500));
  try {
    await assert.rejects(
      () => handleToolCall("collab_file_publish", { path: full }),
      /ausserhalb des Arbeitsverzeichnisses/
    );
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collab_file_publish refuses a text file that looks like a credential until confirmed", async () => {
  const dir = mkdtempSync(join(process.cwd(), "tmp-filetools-"));
  const full = join(dir, "keys.txt");
  writeFileSync(full, "aws = AKIAABCDEFGHIJKLMNOP\n");
  const mock = installFetchMock(() => jsonResponse({ error: "must not be called" }, 500));
  try {
    await assert.rejects(
      () => handleToolCall("collab_file_publish", { path: relative(process.cwd(), full) }),
      /Zugangsschluessel/
    );
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collab_file_publish accepts a credential-shaped file only with confirm_secret", async () => {
  const dir = mkdtempSync(join(process.cwd(), "tmp-filetools-"));
  const full = join(dir, "keys.txt");
  writeFileSync(full, "aws = AKIAABCDEFGHIJKLMNOP\n");
  const bytes = readFileSync(full);
  const sha = createHash("sha256").update(bytes).digest("hex");
  let posted = false;
  const mock = installFetchMock((url, init = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    if (u.endsWith("/v1/collabs")) return collabResponse();
    if (u.endsWith(`/v1/collabs/${COLLAB}/files`) && method === "POST") {
      posted = true;
      return jsonResponse({ upload_id: UPLOAD }, 201);
    }
    if (u.includes(`/file-uploads/${UPLOAD}`) && method === "PUT") return jsonResponse({ stored: true });
    if (u.includes(`/file-uploads/${UPLOAD}/commit`) && method === "POST") {
      return jsonResponse({
        file: { file_id: FILE, name: "keys.txt" },
        version: { version_id: VERSION, version_no: 1, sha256: sha, size_bytes: bytes.length, mime_type: "text/plain" },
      }, 201);
    }
    return jsonResponse({ error: `unexpected ${method} ${u}` }, 500);
  });
  try {
    const out = await handleToolCall("collab_file_publish", {
      path: relative(process.cwd(), full),
      confirm_secret: true,
    });
    assert.equal(posted, true);
    assert.equal(JSON.parse(out.content[0].text).sha256, sha);
  } finally {
    mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

const SESSION_MARKER = ".kwclaude-session-files.json";
const markSessionDir = (dir) => writeFileSync(join(dir, SESSION_MARKER), JSON.stringify({ v: 1, kind: "kwclaude-session-files" }));

function publishFetchMock(onPost) {
  return installFetchMock((url, init = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    if (u.endsWith("/v1/collabs")) return collabResponse();
    if ((u.endsWith(`/v1/collabs/${COLLAB}/files`) || u.includes("/versions")) && method === "POST") {
      onPost(JSON.parse(init.body), u);
      return jsonResponse({ upload_id: UPLOAD }, 201);
    }
    if (u.includes(`/file-uploads/${UPLOAD}`) && method === "PUT") return jsonResponse({ stored: true });
    if (u.includes(`/file-uploads/${UPLOAD}/commit`) && method === "POST") {
      return jsonResponse({
        file: { file_id: FILE, name: "bericht.md" },
        version: { version_id: VERSION, version_no: 2, sha256: "a".repeat(64), size_bytes: 3, mime_type: "text/markdown" },
      }, 201);
    }
    return jsonResponse({ error: `unexpected ${method} ${u}` }, 500);
  });
}

test("collab_file_publish accepts a file from a kwclaude-marked session-file directory (WI 11795377)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kwos-session-area-"));
  markSessionDir(dir);
  const full = join(dir, "bericht-abc123.md");
  writeFileSync(full, "neu");
  let posted;
  const mock = publishFetchMock((body) => { posted = body; });
  try {
    const out = await handleToolCall("collab_file_publish", { path: full });
    assert.equal(JSON.parse(out.content[0].text).file_id, FILE);
    assert.equal(posted.name, "bericht-abc123.md");
    assert.equal(posted.mime_type, "text/markdown");
  } finally {
    mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the sidecar makes an edited channel copy the NEXT VERSION of that file without guessing ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kwos-session-area-"));
  markSessionDir(dir);
  const full = join(dir, "Anhang-9c1cf0.md");
  writeFileSync(full, "bearbeitet");
  writeFileSync(`${full}.kwcollab.json`, JSON.stringify({
    v: 1, kind: "collab-copy", collab_id: COLLAB, file_id: FILE, version_id: VERSION,
    name: "Anhang.md", mime_type: "text/markdown", sha256: "b".repeat(64),
  }));
  let posted;
  let postUrl;
  const mock = publishFetchMock((body, url) => { posted = body; postUrl = String(url); });
  try {
    await handleToolCall("collab_file_publish", { path: full });
    assert.match(String(postUrl), new RegExp(`/files/${FILE}/versions$`));
    assert.equal(posted.base_version_id, VERSION);
    assert.equal(posted.name, undefined);
  } finally {
    mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sidecar of another file refuses a mismatching explicit file_id; metadata files never publish", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kwos-session-area-"));
  markSessionDir(dir);
  const full = join(dir, "Anhang-9c1cf0.md");
  writeFileSync(full, "x");
  writeFileSync(`${full}.kwcollab.json`, JSON.stringify({
    v: 1, kind: "collab-copy", collab_id: COLLAB, file_id: FILE, version_id: VERSION,
    name: "Anhang.md", mime_type: "text/markdown", sha256: "b".repeat(64),
  }));
  const mock = installFetchMock(() => jsonResponse({ error: "must not be called" }, 500));
  try {
    await assert.rejects(
      () => handleToolCall("collab_file_publish", { path: full, file_id: "99999999-9999-4999-8999-999999999999" }),
      /gehoert zu Datei/,
    );
    await assert.rejects(
      () => handleToolCall("collab_file_publish", { path: join(dir, SESSION_MARKER) }),
      /Metadaten-Datei/,
    );
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a directory without the kwclaude marker stays refused and names resolved path, size and type (AC-023)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kwos-unmarked-"));
  const full = join(dir, "bericht.md");
  writeFileSync(full, "abc");
  const mock = installFetchMock(() => jsonResponse({ error: "must not be called" }, 500));
  try {
    await assert.rejects(
      () => handleToolCall("collab_file_publish", { path: full }),
      (e) => /ausserhalb des Arbeitsverzeichnisses/.test(e.message)
        && e.message.includes(full) && /Groesse: 3 Byte/.test(e.message) && /Typ: \.md/.test(e.message),
    );
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collab_files names an old relay instead of a bare 404 (AC-COLLAB-FILE-046)", async () => {
  const mock = installFetchMock((url) => {
    if (String(url).endsWith("/v1/collabs")) return collabResponse();
    return jsonResponse({ error: "not found" }, 404);
  });
  try {
    await assert.rejects(() => handleToolCall("collab_files", {}), /Relay zu alt/);
  } finally {
    mock.restore();
  }
});

test("collab_file_get writes a READ-ONLY reference copy (AC-COLLAB-FILE-025)", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX mode bits");
  const bytes = Buffer.from("read me");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const cache = mkdtempSync(join(tmpdir(), "kwos-collab-files-ro-"));
  process.env.KWOS_COLLAB_FILES_DIR = cache;
  const mock = installFetchMock((url) => {
    const u = String(url);
    if (u.endsWith("/v1/collabs")) return collabResponse();
    if (u.includes(`/v1/collabs/${COLLAB}/files/${FILE}/versions/${VERSION}/bytes`)) return bytesResponse(bytes, "text/markdown");
    if (u.endsWith(`/v1/collabs/${COLLAB}/files/${FILE}`)) {
      return jsonResponse({
        file: fileRow(),
        versions: [{ version_id: VERSION, version_no: 2, mime_type: "text/markdown", size_bytes: bytes.length, sha256: sha }],
      });
    }
    return jsonResponse({ error: `unexpected ${u}` }, 500);
  });
  try {
    const out = await handleToolCall("collab_file_get", { file_id: FILE, file_version_id: VERSION });
    const got = JSON.parse(out.content[0].text);
    assert.equal(got.sha256, sha);
    assert.equal(statSync(got.path).mode & 0o777, 0o400);
  } finally {
    mock.restore();
    rmSync(cache, { recursive: true, force: true });
  }
});

test("collab_send passes file_version_ids to the message body", async () => {
  const other = "44444444-4444-4444-8444-444444444444";
  let body;
  const mock = installFetchMock((url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/v1/collabs")) return collabResponse();
    if (u.endsWith(`/v1/collabs/${COLLAB}/messages`)) {
      body = JSON.parse(init.body);
      return jsonResponse({ message: { seq: 3 }, claude_streak: 1 }, 201);
    }
    return jsonResponse({ error: `unexpected ${u}` }, 500);
  });
  try {
    await handleToolCall("collab_send", {
      collab_id: COLLAB,
      text: "siehe die beiden Fassungen",
      file_version_ids: [VERSION, other],
    });
    assert.deepEqual(body.file_version_ids, [VERSION, other]);
  } finally {
    mock.restore();
  }
});
