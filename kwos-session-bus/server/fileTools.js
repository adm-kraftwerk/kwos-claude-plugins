// The channel's shared files (WI 11701161) -- the agent's side of the inventory.
//
// The relay owns the registry, the blob store and the linear versions (litellm:
// relay/collabFileRoutes.js, relay/collabFileRules.js). This file only drives the routes with the
// session's own bearer and turns the answers into something an agent can act on:
//
//   collab_files        -- metadata only, never bytes
//   collab_file_get     -- ONE version downloaded to a private local cache, never base64
//   collab_file_publish -- a file from THIS worktree, two-step upload
//
// THE THREE RULES THAT SHAPE THE CODE, not just the descriptions:
//
// 1. NO BYTES IN CONTEXT. A tool result is read by a language model; base64 is noise and cost. A
//    download becomes a path the agent can open with its own tools, and the answer names sha256,
//    size and version so the caller can check what it got.
// 2. NO AUTOMATIC DOWNLOAD OR PUBLISH. Listing is free of side effects; get and publish happen
//    only when the agent calls them.
// 3. PUBLISH READS THE SESSION'S OWN WORKTREE. A path outside it is refused: a shared channel is
//    not a way around the file boundary of the session. Symlinks are resolved before the check, so
//    a link inside the tree cannot point out of it.
//
// PATHS ARE LOCAL AND PRIVATE. Downloads go under the plugin's config directory
// (`~/.config/kraftwerk/collab-files/...`), never into the project tree -- otherwise a downloaded
// document would appear in the next `git status`. Directories are 0700, files 0600.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import {
  basename as baseName, dirname as dirName, extname as extName, isAbsolute as isAbsolutePath,
  join as joinPath, relative as relativePath, resolve as resolvePath, sep as pathSep,
} from "node:path";

import { config } from "./config.js";
import { getAccessToken } from "./auth.js";
import { call } from "./relay-client.js";
import * as collab from "./collab.js";
import { looksLikeSecret } from "./codeGit.js";

/** 25 MiB -- the relay's own ceiling (relay/collabFileRules.js::COLLAB_FILE_MAX_BYTES). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** The relay's full type list, keyed by the extension that may produce it. */
const MIMES_BY_EXT = new Map([
  [".pdf", ["application/pdf"]],
  [".docx", ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"]],
  [".xlsx", ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]],
  [".pptx", ["application/vnd.openxmlformats-officedocument.presentationml.presentation"]],
  [".jpg", ["image/jpeg"]],
  [".jpeg", ["image/jpeg"]],
  [".png", ["image/png"]],
  [".webp", ["image/webp"]],
  [".gif", ["image/gif"]],
  [".txt", ["text/plain"]],
  [".text", ["text/plain"]],
  [".md", ["text/markdown"]],
  [".markdown", ["text/x-markdown"]],
  [".csv", ["text/csv", "application/vnd.ms-excel"]],
  [".json", ["application/json"]],
  [".diff", ["text/x-diff"]],
  [".patch", ["text/x-diff"]],
  [".log", ["text/plain"]],
  [".doc", ["application/msword"]],
  [".xls", ["application/vnd.ms-excel"]],
  [".zip", ["application/zip"]],
]);

/** The closed type list the schema offers (same values as relay/collabFileRules.js). */
export const ALLOWED_MIMES = [...new Set([...MIMES_BY_EXT.values()].flat())];

/** The relay's file kinds (relay/collabFileRules.js::COLLAB_FILE_KINDS). */
export const FILE_KINDS = ["document", "evidence", "archive", "reference", "code"];

const COLLAB_ID = { type: "string", description: "Nur nötig, wenn diese Session in mehreren Kanälen ist" };
const FILE_ID = { type: "string", description: "UUID der Datei (file_id aus collab_files)" };
const VERSION_ID = { type: "string", description: "UUID einer Fassung (head_version_id aus collab_files)" };

export const FILE_TOOLS = [
  {
    name: "collab_files",
    description:
      "Listet die geteilten Dateien des kwcollab-Kanals: Name, Art, Zustand, Fassungszahl und die " +
      "KOPF-Fassung (version_id, Nummer, Typ, Groesse, sha256) -- nur Metadaten, es wird nichts " +
      "heruntergeladen. Vor collab_file_get hier suchen; mit `query` ueber den Namen und `kind` " +
      "ueber die Art filtern. Die Antwort nennt file_id und head_version_id (die version_id der " +
      "Kopffassung), die beide Werkzeuge brauchen. Fuer einen bestimmten alten Stand danach " +
      "collab_file_get aufrufen.",
    inputSchema: {
      type: "object",
      properties: {
        collab_id: COLLAB_ID,
        query: { type: "string", description: "Suchtext im Dateinamen (Teilzeichenkette)" },
        kind: { type: "string", enum: FILE_KINDS, description: "Nur Dateien dieser Art" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Hoechstens so viele Zeilen (Standard 50)" },
        before: { type: "string", description: "next_before aus der vorigen Antwort, fuer die naechste Seite" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "collab_file_get",
    description:
      "Holt EINE Fassung einer geteilten Datei auf diesen Rechner und nennt den lokalen Pfad -- " +
      "der Inhalt kommt NICHT als Base64 in die Antwort. Ablage ist der private, SCHREIBGESCHUETZTE " +
      "Cache des Plugins ausserhalb des Projektbaums; den Inhalt mit dem eigenen Datei-Werkzeug " +
      "dort lesen. Zum Bearbeiten eine Arbeitskopie anlegen (z. B. in der Sitzungsablage) und diese " +
      "veroeffentlichen. Antwort: path, name, " +
      "sha256, size_bytes, version_no, mime_type -- damit laesst sich pruefen, ob es die erwartete " +
      "Fassung ist. file_id ist optional; ohne Angabe wird die Datei zur Fassung gesucht. Nur " +
      "aufrufen, wenn der Inhalt wirklich gebraucht wird (kein automatischer Download).",
    inputSchema: {
      type: "object",
      properties: {
        file_version_id: VERSION_ID,
        file_id: { ...FILE_ID, description: "UUID der Datei; ohne Angabe wird sie zur Fassung gesucht" },
        collab_id: COLLAB_ID,
      },
      required: ["file_version_id"],
      additionalProperties: false,
    },
  },
  {
    name: "collab_file_publish",
    description:
      "Stellt eine Datei in den kwcollab-Kanal (neue Datei oder neue Fassung). Der Pfad muss im " +
      "Arbeitsverzeichnis dieser Sitzung liegen ODER eine vom kwclaude-Host mit signierter Freigabe " +
      "uebergebene Arbeitskopie einer Kanaldatei sein (mit 'In dieser Sitzung verwenden' geholt; " +
      "Sidecar `<datei>.kwcollab.json`). Ein selbst angelegter Marker oder Sidecar ohne Host-" +
      "Signatur autorisiert nichts; Symlinks werden aufgeloest, ein Ziel ausserhalb wird abgelehnt " +
      "(die Meldung nennt den aufgeloesten Pfad, Groesse und Typ). Bei einer solchen Arbeitskopie " +
      "wird die Datei OHNE file_id/base_version_id als NEUE FASSUNG derselben Datei " +
      "veroeffentlicht; fuer eine neue Fassung einer bekannten Datei file_id UND base_version_id " +
      "(die aktuelle head_version_id) nennen -- der file_id der Kopie bleibt derselbe. Ein " +
      "Arbeitsauftrag zur Bearbeitung dieser gemeinsamen Datei im gemeinsamen Kontext autorisiert " +
      "die Veroeffentlichung des fertigen Ergebnisses als diese neue Fassung (einmal). Erlaubt " +
      "sind die Typen des Kanals (PDF, Office, Bilder, Text/Markdown/CSV/JSON, Diffs/Logs, ZIP) " +
      "bis 25 MiB; der Typ folgt der Endung. Sieht eine Textdatei wie ein Zugangsschluessel aus, " +
      "bricht das Werkzeug ab -- dann nur mit `confirm_secret: true` wiederholen, wenn der Mensch " +
      "die Veroeffentlichung ausdruecklich freigegeben hat. Antwort: ids, name, version_no, " +
      "sha256, size -- kein Inhalt. Erst als veroeffentlicht melden, wenn dieses Ergebnis " +
      "bestaetigt ist. Nie auf Verdacht veroeffentlichen.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Pfad der Datei, relativ zum Arbeitsverzeichnis oder absolut darin" },
        file_id: { ...FILE_ID, description: "UUID einer bestehenden Datei -- dann entsteht eine neue Fassung" },
        base_version_id: {
          type: "string",
          description: "Nur mit file_id: die aktuelle head_version_id, auf der die neue Fassung aufbaut",
        },
        name: { type: "string", description: "Anzeigename im Kanal (Standard: Dateiname)" },
        mime_type: { type: "string", enum: ALLOWED_MIMES, description: "Nur noetig, wenn die Endung zwei Typen zulaesst" },
        note: { type: "string", description: "Ein Satz zu dieser Fassung (optional)" },
        collab_id: COLLAB_ID,
        confirm_secret: {
          type: "boolean",
          description: "Nur nach ausdruecklicher Freigabe des Menschen: Textdatei trotz Schluessel-Muster veroeffentlichen",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

export const FILE_TOOL_NAMES = new Set(FILE_TOOLS.map((t) => t.name));

const textResult = (t) => ({ content: [{ type: "text", text: t }] });
const jsonResult = (v) => textResult(JSON.stringify(v, null, 2));

/** Where the plugin keeps downloaded files: one private directory, outside the project tree. */
export function cacheRoot(env = process.env) {
  const named = String(env.KWOS_COLLAB_FILES_DIR ?? "").trim();
  if (named !== "") return named;
  const base = platform() === "win32"
    ? env.LOCALAPPDATA || joinPath(env.HOME || homedir(), ".config")
    : joinPath(env.HOME || homedir(), ".config");
  return joinPath(base, "kraftwerk", "collab-files");
}

/** A path component that cannot climb out of the cache: ids and names become plain file names. */
function safeComponent(value, fallback = "_") {
  const out = String(value ?? "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^\.+/, "_")
    .slice(0, 120);
  return out === "" ? fallback : out;
}

/** The session's working directory -- the boundary publish may not leave. */
function workdir() {
  return process.cwd();
}

function assertInside(realFile, realRoot) {
  const rel = relativePath(realRoot, realFile);
  if (rel === "" || rel === ".." || rel.startsWith(`..${pathSep}`) || isAbsolutePath(rel)) {
    const err = new Error(
      `Die Datei liegt ausserhalb des Arbeitsverzeichnisses dieser Sitzung (${realRoot}). ` +
        "In den Kanal kommen nur Dateien aus dem eigenen Baum oder aus der kwclaude-Sitzungsablage " +
        "-- eine Kopie dorthin legen oder den Menschen fragen; von hier wird nichts nach draussen gelesen."
    );
    err.code = "OUTSIDE_WORKDIR";
    throw err;
  }
}

/**
 * THE KWCLAUDE SESSION-FILE AREA (WI 11795377, same contract as litellm
 * `kwterm/node/src/sessionArea.ts`).
 *
 * SECURITY (review C, 2026-12-16): a marker directory or a plain sidecar is METADATA ONLY and
 * never authorizes a publication -- any local process can create one. Authorization to publish a
 * file outside the worktree is an HMAC-SHA256 SIGNED GRANT issued by the kwclaude host with the
 * key in `<config>/session-files.key` (0600). The grant binds the session WORKDIR (real path),
 * COLLAB, FILE, VERSION, expiry and nonce. This tool verifies the signature with the same key,
 * requires its own real working directory to equal the grant's workdir, and (after resolving the
 * channel) that the target channel equals the grant's collab.
 */
const SESSION_FILES_MARKER = ".kwclaude-session-files.json";
const COLLAB_COPY_SIDECAR_SUFFIX = ".kwcollab.json";

function sessionFilesKeyPath() {
  const named = String(process.env.KW_SESSION_FILES_KEY_FILE ?? "").trim();
  if (named !== "") return named;
  const base = platform() === "win32"
    ? process.env.LOCALAPPDATA || joinPath(process.env.USERPROFILE || homedir(), ".config")
    : joinPath(process.env.HOME || homedir(), ".config");
  return joinPath(base, "kraftwerk", "session-files.key");
}

/** The verified sidecar grant of a working copy, or null (absent / tampered / expired / other workdir). */
function readCollabCopySidecar(realFile, sessionWorkdir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(`${realFile}${COLLAB_COPY_SIDECAR_SUFFIX}`, "utf8"));
  } catch {
    return null;
  }
  if (parsed?.v !== 1 || parsed?.kind !== "session-file-grant") return null;
  for (const key of ["workdir", "collab_id", "file_id", "version_id", "name", "mime_type", "sha256", "nonce", "sig"]) {
    if (typeof parsed[key] !== "string" || parsed[key].trim() === "") return null;
  }
  if (!Number.isFinite(parsed.exp) || parsed.exp <= Math.floor(Date.now() / 1000)) return null;
  if (parsed.workdir !== sessionWorkdir) return null;
  let key;
  try {
    const hex = readFileSync(sessionFilesKeyPath(), "utf8").trim();
    if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
    key = Buffer.from(hex, "hex");
  } catch {
    return null;
  }
  const canonical = JSON.stringify([
    parsed.v, parsed.kind, parsed.workdir, parsed.collab_id, parsed.file_id, parsed.version_id,
    parsed.name, parsed.mime_type, parsed.sha256, parsed.exp, parsed.nonce,
  ]);
  const expected = createHmac("sha256", key).update(canonical).digest();
  const given = Buffer.from(String(parsed.sig), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected) ? parsed : null;
}

/** The marker and sidecars are metadata of the area, never documents to publish. */
function isSessionAreaMetadata(realFile) {
  const name = baseName(realFile);
  return name === SESSION_FILES_MARKER || name.endsWith(COLLAB_COPY_SIDECAR_SUFFIX);
}

/** An old relay has no file routes: say so instead of surfacing a bare 404. */
function relayTooOld(cause) {
  const err = new Error(
    "Relay zu alt: dieser Relay kennt die gemeinsamen Dateien noch nicht (die Dateirouten fehlen). " +
      "Es wurde nichts veroeffentlicht. Der Relay muss aktualisiert werden, bevor Dateien geteilt " +
      "werden koennen."
  );
  err.code = "RELAY_TOO_OLD";
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** The one type a name may carry; an explicit type has to be one of that extension's types. */
export function mimeForName(name, explicit) {
  const ext = extName(String(name ?? "")).toLowerCase();
  const allowed = MIMES_BY_EXT.get(ext);
  if (!allowed) {
    throw new Error(
      `Dateityp "${ext || "(ohne Endung)"}" ist im Kanal nicht erlaubt. Erlaubt sind: ` +
        [...MIMES_BY_EXT.keys()].join(", ") + "."
    );
  }
  if (explicit === undefined || explicit === null || explicit === "") return allowed[0];
  if (!allowed.includes(explicit)) {
    throw new Error(`mime_type "${explicit}" passt nicht zur Endung "${ext}" (${allowed.join(" oder ")}).`);
  }
  return explicit;
}

function assertName(name) {
  const value = String(name ?? "").trim();
  if (value === "" || value.includes("\0") || /[\r\n]/.test(value)) {
    throw new Error("Der Dateiname ist leer oder enthaelt einen Zeilenumbruch.");
  }
  if (Array.from(value).length > 200) throw new Error("Der Dateiname ist laenger als 200 Zeichen.");
  return value;
}

/** Raw requests (bytes in, bytes out) -- `call()` parses JSON, which these routes do not answer. */
async function rawFetch(path, { method = "GET", body, headers = {} } = {}) {
  if (!config.relayUrl) throw new Error("KWOS_RELAY_URL ist nicht gesetzt.");
  const token = await getAccessToken();
  const res = await fetch(`${config.relayUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...headers },
    body,
  });
  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    let detail = raw;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
      if (parsed?.error) detail = parsed.error;
    } catch { /* not JSON: keep the raw text */ }
    const err = new Error(`Relay ${method} ${path} -> ${res.status}: ${detail}`);
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return res;
}

function fileLine(f) {
  const head = f.head_version || {};
  const version = head.version_no === undefined ? "?" : `v${head.version_no}`;
  return [
    `- ${String(f.name ?? "?").replace(/[\r\n]+/g, " ")}`,
    `[${f.kind ?? "?"}, ${f.state ?? "?"}]`,
    `file_id=${f.file_id}`,
    `head_version_id=${head.version_id ?? "?"}`,
    version,
    head.mime_type ?? "?",
    `${Number(head.size_bytes ?? 0)} B`,
    `Stand ${f.updated_at ?? "?"}`,
    Number(f.version_count) > 1 ? `${f.version_count} Fassungen` : "",
  ].filter(Boolean).join(" · ");
}

/**
 * GET /v1/collabs/{id}/files -- the inventory page. Metadata only: no route here reads a blob.
 */
export async function listFiles({ collabId, query, kind, limit, before } = {}) {
  const c = await collab.resolveCollab(collabId);
  const params = new URLSearchParams();
  const q = String(query ?? "").trim();
  if (q !== "") params.set("q", q.slice(0, 200));
  const k = String(kind ?? "").trim();
  if (k !== "" && !FILE_KINDS.includes(k)) {
    throw new Error(`Unbekannte Dateiart "${k}" -- erlaubt sind: ${FILE_KINDS.join(", ")}.`);
  }
  if (k !== "") params.set("kind", k);
  const n = Number(limit);
  params.set("limit", String(Number.isFinite(n) ? Math.min(200, Math.max(1, Math.trunc(n))) : 50));
  const b = String(before ?? "").trim();
  if (b !== "") params.set("before", b);
  let data;
  try {
    ({ data } = await call(
      `/v1/collabs/${encodeURIComponent(c.collab_id)}/files?${params.toString()}`
    ));
  } catch (e) {
    if (e?.status === 404) throw relayTooOld(e);
    throw e;
  }
  const files = Array.isArray(data?.files) ? data.files : [];
  const next = typeof data?.next_before === "string" ? data.next_before : null;
  if (files.length === 0) {
    return { collab: c, files, next_before: next };
  }
  const lines = [
    `Kanal ${c.collab_id} (Workitem ${c.workitem}): ${files.length} Datei(en).`,
    ...files.map(fileLine),
    ...(next ? [`Weitere Seite: before=${next}`] : []),
  ];
  return { collab: c, files, next_before: next, text: lines.join("\n") };
}

/**
 * GET .../files/{fid}/versions/{vid}/bytes -- one version to a private local file.
 *
 * The metadata call comes first: it names the file and the version and carries sha256 and size, so
 * the download can be CHECKED before it is written. A mismatch is an error, not a file with a
 * surprising content.
 */
export async function getFile({ fileVersionId, fileId, collabId } = {}) {
  const vid = String(fileVersionId ?? "").trim();
  if (vid === "") throw new Error("collab_file_get braucht file_version_id (head_version.version_id aus collab_files).");
  const c = await collab.resolveCollab(collabId);
  const base = `/v1/collabs/${encodeURIComponent(c.collab_id)}/files`;

  let fid = String(fileId ?? "").trim();
  if (fid === "") {
    // The version does not name its file on the wire; the inventory's head does. An older stand
    // of a known file still needs `file_id` -- said plainly instead of downloading every detail.
    const { data } = await call(`${base}?limit=200`);
    const hit = (data?.files || []).find((f) => f?.head_version?.version_id === vid);
    if (!hit) {
      throw new Error(
        `Zur Fassung ${vid} wurde im Kanal keine Datei mit genau diesem Kopf gefunden -- ` +
          "file_id aus collab_files nennen (aeltere Fassungen stehen nicht im Kopf)."
      );
    }
    fid = hit.file_id;
  }

  const detail = await call(`${base}/${encodeURIComponent(fid)}`);
  const file = detail.data?.file;
  const version = (detail.data?.versions || []).find((v) => v?.version_id === vid);
  if (!file) throw new Error(`Datei ${fid} ist im Kanal unbekannt.`);
  if (!version) throw new Error(`Fassung ${vid} gehoert nicht zu Datei ${fid}.`);

  const res = await rawFetch(`${base}/${encodeURIComponent(fid)}/versions/${encodeURIComponent(vid)}/bytes`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (typeof version.sha256 === "string" && version.sha256.toLowerCase() !== sha) {
    throw new Error(
      `Download von ${file.name} v${version.version_no} ist nicht die angekuendigte Fassung ` +
        `(sha256 ${sha} statt ${version.sha256}).`
    );
  }
  if (Number(version.size_bytes) !== bytes.length) {
    throw new Error(
      `Download von ${file.name} v${version.version_no} hat ${bytes.length} Byte, angekuendigt ` +
        `waren ${version.size_bytes}.`
    );
  }

  const dir = joinPath(
    cacheRoot(),
    safeComponent(c.collab_id, "collab"),
    safeComponent(fid, "datei"),
    safeComponent(vid, "fassung")
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const target = joinPath(dir, safeComponent(file.name, "datei"));
  // AC-COLLAB-FILE-025: the materialised reference copy is READ-ONLY (0400, not 0600). Editing
  // happens on a working copy handed over by the host, never on the immutable reference.
  writeFileSync(target, bytes, { mode: 0o400 });
  chmodSync(target, 0o400);

  return {
    path: target,
    name: file.name,
    sha256: sha,
    size_bytes: bytes.length,
    version_no: version.version_no,
    mime_type: version.mime_type,
    file_id: fid,
    file_version_id: vid,
    collab_id: c.collab_id,
  };
}

/**
 * The two-step upload: metadata (POST) -> bytes (PUT) -> commit (POST).
 *
 * Everything local is settled first -- path, size, type, secret shape -- so a refused file costs
 * no upload row on the relay. The commit is the only step that makes the version visible; a
 * failure before it leaves a pending upload that the relay expires after an hour.
 */
export async function publishFile({
  path, fileId, baseVersionId, name, mimeType, note, collabId, confirmSecret,
} = {}) {
  const given = String(path ?? "").trim();
  if (given === "") throw new Error("collab_file_publish braucht path (eine Datei aus dem Arbeitsverzeichnis).");

  const root = realpathSync(resolvePath(workdir()));
  const absolute = isAbsolutePath(given) ? given : resolvePath(root, given);
  let real;
  try {
    real = realpathSync(absolute);
  } catch {
    throw new Error(`Datei nicht gefunden: ${given}`);
  }
  // TWO LEGAL AREAS: the session worktree, or a copy carrying a SIGNED host grant. A marker
  // directory or a self-written sidecar grants nothing; a file outside both keeps the refusal --
  // naming the resolved path, size and type (AC-023).
  const inWorktree = (() => {
    const rel = relativePath(root, real);
    return !(rel === "" || rel === ".." || rel.startsWith(`..${pathSep}`) || isAbsolutePath(rel));
  })();
  if (isSessionAreaMetadata(real)) {
    throw new Error("Die Metadaten-Datei der Sitzungsablage wird nicht veroeffentlicht.");
  }
  const stat = statSync(real);
  if (!stat.isFile()) throw new Error(`Kein regulaere Datei: ${given}`);
  const sidecar = inWorktree ? null : readCollabCopySidecar(real, root);
  if (!inWorktree && sidecar === null) {
    const ext = extName(real).toLowerCase();
    try {
      assertInside(real, root);
    } catch (e) {
      e.message = `${e.message} Aufgeloester Pfad: ${real}; Groesse: ${stat.size} Byte; Typ: ${ext || "ohne Endung"}.`;
      throw e;
    }
  }
  if (stat.size === 0) throw new Error("Leere Dateien nimmt der Kanal nicht an.");
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`Die Datei ist ${stat.size} Byte gross -- erlaubt sind hoechstens ${MAX_FILE_BYTES} (25 MiB).`);
  }

  // A COPY OF A SHARED FILE KEEPS ITS IDENTITY through the SIGNED host grant; publishing the
  // edited copy is the NEXT VERSION of that channel file, not a second, unrelated document.
  const displayName = assertName(name ?? (sidecar?.name ?? baseName(real)));
  const mime = mimeForName(displayName, mimeType);
  const bytes = readFileSync(real);

  // Only text can carry a readable credential; a PDF or a ZIP is not scanned as if it were text.
  const textLike = mime.startsWith("text/") || mime === "application/json";
  if (textLike && confirmSecret !== true && looksLikeSecret(bytes.toString("utf8"))) {
    throw new Error(
      "Die Datei enthaelt etwas, das wie ein Zugangsschluessel aussieht (AWS-Key, privater " +
        "Schluessel, Token). Nicht veroeffentlichen. Wenn der Mensch die Veroeffentlichung " +
        "ausdruecklich freigegeben hat, mit confirm_secret: true wiederholen -- sonst den " +
        "Schluessel entfernen."
    );
  }

  const explicitFid = String(fileId ?? "").trim();
  const explicitBase = String(baseVersionId ?? "").trim();
  if (sidecar !== null && explicitFid !== "" && explicitFid !== sidecar.file_id) {
    throw new Error(
      `Diese Arbeitskopie gehoert zu Datei ${sidecar.file_id} (${sidecar.name}), nicht zu ${explicitFid}. ` +
        "Fuer eine neue Fassung von " + sidecar.name + " den file_id leer lassen oder den der Kopie nennen."
    );
  }
  const fid = explicitFid !== "" ? explicitFid : (sidecar?.file_id ?? "");
  const baseVersion = explicitBase !== ""
    ? explicitBase
    : (sidecar !== null && sidecar.file_id === fid ? sidecar.version_id : "");
  if (fid !== "" && baseVersion === "") {
    throw new Error("Fuer eine neue Fassung braucht collab_file_publish file_id UND base_version_id (die aktuelle head_version_id).");
  }
  if (fid === "" && baseVersion !== "") {
    throw new Error("base_version_id gehoert zu einer bestehenden Datei -- ohne file_id ist es keine neue Fassung.");
  }

  const c = await collab.resolveCollab(collabId);
  if (sidecar !== null && sidecar.collab_id !== c.collab_id) {
    throw new Error(
      "Diese Arbeitskopie gehoert zu einem anderen Kanal (" + sidecar.collab_id + "). " +
        "Eine Freigabe gilt nur fuer den Kanal, fuer den der Host sie ausgestellt hat."
    );
  }
  const sha = createHash("sha256").update(bytes).digest("hex");
  const base = `/v1/collabs/${encodeURIComponent(c.collab_id)}/files`;

  const meta = fid === ""
    ? {
      name: displayName,
      mime_type: mime,
      size_bytes: bytes.length,
      sha256: sha,
      author_kind: "claude",
      session_id: config.sessionId,
      ...(note ? { note: String(note).slice(0, 2000) } : {}),
    }
    : {
      mime_type: mime,
      size_bytes: bytes.length,
      sha256: sha,
      base_version_id: baseVersion,
      author_kind: "claude",
      session_id: config.sessionId,
      ...(note ? { note: String(note).slice(0, 2000) } : {}),
    };
  let created;
  try {
    created = await call(fid === "" ? base : `${base}/${encodeURIComponent(fid)}/versions`, {
      method: "POST",
      body: meta,
    });
  } catch (e) {
    // AC-COLLAB-FILE-046: on an old relay the file routes do not exist at all (404).
    if (e?.status === 404) throw relayTooOld(e);
    throw e;
  }
  const uploadId = created.data?.upload_id;
  if (typeof uploadId !== "string" || uploadId === "") {
    throw new Error("Der Relay hat den Upload angelegt, aber keine upload_id genannt.");
  }

  await rawFetch(
    `/v1/collabs/${encodeURIComponent(c.collab_id)}/file-uploads/${encodeURIComponent(uploadId)}`,
    { method: "PUT", body: bytes, headers: { "Content-Type": "application/octet-stream" } }
  );

  let committed;
  try {
    committed = await call(
      `/v1/collabs/${encodeURIComponent(c.collab_id)}/file-uploads/${encodeURIComponent(uploadId)}/commit`,
      { method: "POST", body: { author_kind: "claude" } }
    );
  } catch (e) {
    // The relay refuses a version whose base is no longer the head with 409 and names the head.
    // That sentence ("publish a new base") is worth more than "409".
    if (e?.status === 409 && e?.body?.head_version_id !== undefined) {
      throw new Error(
        `Es gibt schon eine neuere Fassung (head_version_id=${e.body.head_version_id}, ` +
          `v${e.body.head_version_no ?? "?"}) -- mit dieser als base_version_id erneut veroeffentlichen.`
      );
    }
    throw e;
  }

  const file = committed.data?.file ?? {};
  const version = committed.data?.version ?? {};
  return {
    collab_id: c.collab_id,
    file_id: file.file_id ?? (fid === "" ? null : fid),
    file_version_id: version.version_id ?? null,
    name: file.name ?? displayName,
    version_no: version.version_no ?? null,
    sha256: version.sha256 ?? sha,
    size_bytes: version.size_bytes ?? bytes.length,
    mime_type: version.mime_type ?? mime,
  };
}

export async function handleFileTool(name, args = {}) {
  switch (name) {
    case "collab_files": {
      const out = await listFiles({
        collabId: args.collab_id,
        query: args.query,
        kind: args.kind,
        limit: args.limit,
        before: args.before,
      });
      if (!out.text) {
        return textResult(`Keine Dateien im Kanal ${out.collab.collab_id} (Workitem ${out.collab.workitem}).`);
      }
      return textResult(out.text);
    }
    case "collab_file_get": {
      return jsonResult(await getFile({
        fileVersionId: args.file_version_id,
        fileId: args.file_id,
        collabId: args.collab_id,
      }));
    }
    case "collab_file_publish": {
      return jsonResult(await publishFile({
        path: args.path,
        fileId: args.file_id,
        baseVersionId: args.base_version_id,
        name: args.name,
        mimeType: args.mime_type,
        note: args.note,
        collabId: args.collab_id,
        confirmSecret: args.confirm_secret,
      }));
    }
    default:
      throw new Error(`Unbekanntes Tool: ${name}`);
  }
}
