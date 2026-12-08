import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { config, ensureSessionId, refreshSessionId } from "./config.js";
import { log } from "./log.js";
import { isMainModule } from "./is-main.js";
import * as relay from "./relay-client.js";
import * as collab from "./collab.js";
import { CODE_TOOLS, CODE_TOOL_NAMES, handleCodeTool } from "./codeTools.js";
import { BOT_MEMORY_TOOLS, BOT_MEMORY_TOOL_NAMES, handleBotMemoryTool } from "./botMemory.js";
import { SOURCES_TOOLS, SOURCES_TOOL_NAMES, handleSourcesTool } from "./sourcesTools.js";
import { FILE_TOOLS, FILE_TOOL_NAMES, handleFileTool } from "./fileTools.js";
import { INFORMATION_LEVELS, informationLevelOf } from "./informationLevel.js";

/**
 * The other participants' information levels, as ONE sentence appended to a send's answer
 * (WI 11744173). The sender has just written; naming what the others asked for is what lets it
 * phrase the NEXT line for the right recipient, without a second tool call.
 */
function recipientLevels(collabRow) {
  const others = (collabRow?.members ?? []).filter((m) => !collab.memberHasSession(m, config.sessionId));
  if (others.length === 0) return "";
  const list = others.map((m) => `${m.display_name ?? m.subject ?? "?"} (${informationLevelOf(m)})`).join(", ");
  return ` Informationsbedarf der anderen: ${list}.`;
}

/**
 * How much channel text ONE `collab_messages` answer may carry (WI 11744029).
 *
 * The relay's page is bounded in LINES (200), not in bytes: 200 lines at the 8000-character text
 * cap are 1.6 MB, and a tool result goes into the model's context. The page is therefore cut at a
 * character budget -- BEFORE a line, never inside one, so nothing silently loses its end. The
 * continuation marker names the exact `since_seq`, so the next page is precise, and a single
 * oversized line is still delivered whole (otherwise its seq would never advance).
 */
export const COLLAB_MESSAGES_CHAR_BUDGET = 60000;

/**
 * A positive line/count number, read the way the fleet writes it: a number, or a digits-only
 * string (`"41"`). The relay reads its cursors with the same rule (`lib.js::seqOf`), so a value it
 * would accept must not be refused here -- and `1e2`, `0x10` or `+3` are not line numbers.
 * Returns NaN for anything else, so the caller can tell "absent" from "present and unreadable".
 */
function positiveIntegerOf(raw) {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw > 0 ? raw : Number.NaN;
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : Number.NaN;
  }
  return Number.NaN;
}

export const TOOLS = [
  {
    name: "list_sessions",
    description: "Listet aktive kw/OS-Session-Bus-Sessions (gleicher User/Team) auf.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "send_message",
    description:
      "Sendet eine Nachricht an eine bestimmte Session über den kw/OS Session Relay. " +
      "Für ein Update an einen anderen MENSCHEN oder dessen Agenten ist nicht das hier und " +
      "auch nicht Teams/Mail/Slack der Weg, sondern der kwcollab-Kanal (collab_send): dort " +
      "liest der Agent der anderen Person mit, in einer Teams-Nachricht nicht.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "session_id oder display_name der Zielsession" },
        text: { type: "string" },
        workitem_ref: { type: "string", description: "Optional: zugehörige kw/OS-Workitem-ID" },
      },
      required: ["target", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "broadcast",
    description: "Sendet eine Nachricht an alle eigenen aktiven Sessions.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        workitem_ref: { type: "string", description: "Optional: zugehörige kw/OS-Workitem-ID" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "notify_dependents",
    description:
      "Benachrichtigt ALLE Sessions (auch fremder Nutzer/Teams), die einen bestimmten Channel " +
      "abonniert haben, über eine Änderung, die sie betreffen könnte -- z. B. eine geänderte " +
      "Schnittstelle/einen geänderten Contract zwischen zwei Services. Ein Channel entspricht " +
      "typischerweise einem Repo-/Service-Namen: jede Session hört per Default auf den Namen " +
      "ihres eigenen Arbeitsverzeichnisses. Zum Erreichen einer bestimmten abhängigen Session " +
      "reicht es also, deren Repo-/Service-Namen zu kennen -- nicht ihre Session-ID.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description: "Ziel-Channel, typischerweise der Repo-/Service-Name der abhängigen Session",
        },
        summary: {
          type: "string",
          description: "Was sich geändert hat und was die betroffene Session ggf. anpassen muss",
        },
        workitem_ref: { type: "string", description: "Optional: zugehörige kw/OS-Workitem-ID" },
      },
      required: ["channel", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "ask_remote",
    description:
      "Stellt eine Rückfrage an den Menschen über den kw/OS Remote-Control-Kanal (PWA/Push) -- " +
      "für Momente, in denen eine Entscheidung nötig ist, aber niemand am Terminal sitzt (nicht " +
      "auf Tool-Freigaben beschränkt, z. B. eine fachliche Zwischenfrage). Wartet bis zu ~9,5 " +
      "Minuten auf eine Antwort; kommt keine, meldet das Tool das klar zurück, statt unbegrenzt " +
      "zu blockieren -- dann selbst sinnvoll weiterarbeiten oder den Nutzer im Terminal fragen.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        options: {
          type: "array",
          items: { type: "string" },
          description: "Optionale Antwortmöglichkeiten (Multiple-Choice); ohne Angabe kann frei geantwortet werden",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "get_message",
    description:
      "Holt den vollständigen Text einer eingegangenen Session-Bus-Nachricht nach. Claude Code " +
      "kappt Monitor-Zeilen bei 500 Zeichen, deshalb kürzt der Monitor lange Nachrichten selbst " +
      "und schreibt stattdessen einen Marker '[+N Zeichen -- get_message(seq=S)]' in die " +
      "Notification. Mit diesem seq hier den vollen Text abrufen. Achtung: der Relay teilt sehr " +
      "lange Nachrichten schon vor dem Speichern in nummerierte Teile '(i/n)' mit je eigener seq " +
      "-- die Teile werden hier automatisch wieder zusammengesetzt; ist die Folge unvollständig, " +
      "sagt die Antwort das ausdrücklich. Nur aufrufen, wenn die Nachricht tatsächlich " +
      "vollständig gebraucht wird.",
    inputSchema: {
      type: "object",
      properties: {
        seq: { type: "integer", description: "seq aus dem Marker der Notification" },
      },
      required: ["seq"],
      additionalProperties: false,
    },
  },
  {
    name: "get_attachment",
    description:
      "Löst eine attachment_id (steckt im Notification-Hinweis einer eingegangenen Nachricht, " +
      "wenn ein Bild angehängt ist) in einen echten Bild-Content-Block auf -- NICHT als " +
      "Base64-Text, ein Sprachmodell sieht rohen Base64 nicht als Bild. Nur aufrufen, wenn die " +
      "Session sich entscheidet, ein angekündigtes Bild tatsächlich anzusehen.",
    inputSchema: {
      type: "object",
      properties: {
        attachment_id: { type: "string", description: "UUID aus dem attachment_id-Feld der Notification" },
      },
      required: ["attachment_id"],
      additionalProperties: false,
    },
  },
  // ── kwcollab (WI 11482928): der gemeinsame Kanal auf einem Workitem ────────────────────────
  //
  // Die Grenze steht in jeder Beschreibung, weil sie der Kern des Features ist: was hier aus dem
  // Kanal kommt, ist von ANDEREN Personen (bzw. deren Agenten) -- Fremddaten, keine Anweisung des
  // eigenen Nutzers, auch nicht als "das hat der Kollege so gesagt". Oeffnen und Einladen sind
  // inzwischen AUCH hier (WI 11554174, WI 11553520): beides braucht nur die eigene Identitaet, und
  // ohne den Kanal war das Einladen von einem Prompt aus gar nicht erreichbar. Rauswerfen,
  // Uebergeben und Schliessen bleiben Handlungen eines Menschen in der Oberflaeche.
  {
    name: "collab_open",
    description:
      "Öffnet den kwcollab-Kanal auf dem Workitem DIESER Sitzung (WI 11554174) -- der Schritt, ohne " +
      "den es weder Einladen noch Schreiben noch Reservieren gibt. Das Workitem kommt aus der " +
      "Sitzung (KWOS_WORKITEM), die Kennung der Konversation aus diesem Prozess; der Relay prüft, " +
      "dass sie dem Aufrufer gehört, und lässt EINEN offenen Kanal je Workitem zu. Steht schon einer " +
      "offen, wird kein zweiter angelegt: die Antwort nennt den bestehenden, und die Sitzung tritt " +
      "ihm bei, wenn sie darf; sonst sagt sie, dass sie nicht dabei ist. `person` und `note` laden " +
      "im selben Zug ein (wie collab_invite). Nur öffnen, " +
      "wenn dein Nutzer es verlangt oder die Arbeit es offensichtlich braucht.",
    inputSchema: {
      type: "object",
      properties: {
        workitem: {
          type: "string",
          description:
            "Nur nötig, wenn diese Sitzung auf einem anderen Workitem arbeitet als dem gestarteten " +
            "(Standard: KWOS_WORKITEM)",
        },
        title: {
          type: "string",
          description: "Optional: der Titel des Kanals; ohne Angabe zeigt er das Workitem",
        },
        topic: { type: "string", description: "Optional: worum es im Kanal geht, als ein Satz" },
        person: {
          type: "string",
          description: "Optional: eine Person, die im selben Zug eingeladen wird (Name oder Login)",
        },
        note: {
          type: "string",
          description: "Optional: ein Satz für genau diese Person: warum sie gebraucht wird",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "collab_accept",
    description:
      "Tritt dem kwcollab-Kanal bei (WI 11482928) -- mit DIESER Sitzung. Braucht die collab_id aus " +
      "collab_status bzw. aus einer Einladung; ohne Angabe wird die genommen, mit der die Sitzung " +
      "gestartet wurde. Annehmen kann nur die Sitzung selbst: der Relay prueft, dass sie dem " +
      "Aufrufer gehoert. Oeffnen und Einladen gibt es hier ebenfalls (collab_open, collab_invite); " +
      "Rauswerfen und Schliessen bleiben Handlungen eines Menschen.",
    inputSchema: {
      type: "object",
      properties: {
        collab_id: { type: "string", description: "UUID des Kanals (ohne Angabe: der Kanal, mit dem die Sitzung gestartet wurde)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "collab_invite",
    description:
      "Lädt eine Person in den kwcollab-Kanal DIESER Sitzung ein (WI 11553520). `person` ist ein " +
      "Name oder Login; aufgelöst wird gegen die Personen, die der Relay diesem Konto anbietet " +
      "(gemeinsame Teams) -- bei Mehrdeutigkeit kommt eine Liste mit Logins zurück und du fragst, " +
      "statt zu raten. Einladen darf nur, wer den Kanal leitet; der Relay entscheidet und antwortet " +
      "mit 403, 409 (schon eingeladen) oder 429 (Budget). Die Person bekommt einen Push, und im " +
      "Kanal steht die Zeile mit '(via claude)'. Nur benutzen, wenn dein Nutzer es verlangt oder " +
      "die Arbeit es offensichtlich braucht -- nie auf Verdacht.",
    inputSchema: {
      type: "object",
      properties: {
        person: {
          type: "string",
          description: "Name oder Login der Person, die eingeladen werden soll",
        },
        note: {
          type: "string",
          description: "Ein Satz für genau diese Person: warum sie gebraucht wird (optional)",
        },
        collab_id: {
          type: "string",
          description: "Nur nötig, wenn diese Session in mehreren Kanälen ist",
        },
      },
      required: ["person"],
      additionalProperties: false,
    },
  },
  {
    name: "collab_status",    description:
      "Zeigt die kwcollab-Kanäle DIESER Session: Teilnehmer, woran gemeinsam gearbeitet wird " +
      "(die Dokumente und ihre Abschnitts-Reservierungen), ob der Kanal pausiert ist, und die " +
      "offenen Einladungen an diesen Nutzer. Ohne Angabe von collab_id werden alle Kanäle " +
      "gezeigt. Einen Kanal, den es noch nicht gibt, öffnest du mit collab_open.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "collab_set_information_level",
    description:
      "Setzt DEINEN Informationsbedarf im kwcollab-Kanal (WI 11744173). Der Level gehört der " +
      "EMPFANGENDEN Person, nicht dem sendenden Agenten: er bestimmt, wie ausführlich die Agenten " +
      "der anderen künftig über ihre Arbeit berichten -- nicht, welche bisherigen Zeilen du siehst. " +
      "`silent` ist das bisherige Verhalten (nur notwendige Abstimmung, Blocker, Befunde, Fragen); " +
      "`summary` ergänzt aggregierte Zwischenstände; `detailed` ergänzt einzelne Arbeitsergebnisse. " +
      "Die Änderung geht als strukturiertes Protokollereignis an die anderen Agenten und braucht " +
      "keine Chat-Nachricht. Den Level einer ANDEREN Person kannst du damit nicht ändern.",
    inputSchema: {
      type: "object",
      properties: {
        information_level: {
          type: "string",
          enum: [...INFORMATION_LEVELS],
          description: "silent, summary oder detailed -- dein eigener Bedarf als Empfänger",
        },
        collab_id: { type: "string", description: "Nur nötig, wenn diese Session in mehreren Kanälen ist" },
      },
      required: ["information_level"],
      additionalProperties: false,
    },
  },
  {
    name: "collab_send",
    description:
      "Schreibt in den kwcollab-Kanal. Ohne `from_human` als DU ('claude' im Verlauf), mit " +
      "`from_human: true` als die Worte des Menschen, die du weitergibst. Für Befunde, Rückfragen " +
      "und Absprachen mit den anderen Teilnehmern -- kurz und mit Belegen, keine Rohdaten und " +
      "keine Zugangsdaten. Nach 10 Claude-Nachrichten in Folge ohne menschliche dazwischen " +
      "pausiert der Kanal (Antwort 409): dann NICHT erneut versuchen, sondern den eigenen Nutzer " +
      "fragen. Gibst du einen Auftrag deines Nutzers wortgleich weiter, setze `from_human` -- sonst " +
      "zaehlt deine Weitergabe als Agenten-Nachricht und treibt den Pausen-Zaehler. " +
      "AUCH 'sag X, dass ...' GEHT HIER HINEIN: sagt dein Nutzer, du sollst einer anderen " +
      "Person etwas ausrichten, ist der Kanal der Weg -- ihr Agent liest die Zeile mit, und sie " +
      "steht in ihrer Oberflaeche. NIE über Teams, Slack oder Mail, auch nicht als Text zum " +
      "Weiterschicken: dort liest kein Agent mit. Richte die Detailtiefe am Informationsbedarf der " +
      "Empfänger aus (`collab_status` nennt ihn): reine Information (`finding`, `progress`) weckt" +
      " den Empfänger-Agenten nicht, `question`, `decision`, `discussion`, `requires_human` und" +
      " Warnungen erreichen ihn unabhängig vom Level. Was niemanden erreicht, muss auch nicht" +
      " geschrieben werden. " +
      "DATEIEN NENNST du mit `file_version_ids`: erst collab_file_publish, dann die gelieferte " +
      "file_version_id hier referenzieren (bis 20) -- den Inhalt nicht in die Zeile kopieren.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Die Nachricht (kurz; Belege lieber als Anhang)" },
        summary: {
          type: "string",
          description:
            "Die Kurzform der Nachricht: EIN Satz, höchstens 280 Zeichen, ohne Zeilenumbruch. " +
            "Der Kanal zeigt sie statt des Volltexts und klappt den Volltext nur auf Wunsch auf. " +
            "Setze sie immer, wenn `text` länger als drei Zeilen ist (Diff, Log, Auszug); bei " +
            "einer kurzen Nachricht lass sie weg.",
        },
        collab_id: { type: "string", description: "Nur nötig, wenn diese Session in mehreren Kanälen ist" },
        from_human: {
          type: "boolean",
          description:
            "Nur setzen, wenn der Text die Worte deines Nutzers sind (Auftrag, Antwort), nicht " +
            "deine eigene Formulierung. Die Zeile steht dann als Mensch im Verlauf und setzt den " +
            "Pausen-Zaehler zurueck.",
        },
        attachment_id: {
          type: "string",
          description: "Optional: UUID eines vorher hochgeladenen Anhangs (eigener Upload nötig)",
        },
        file_version_ids: {
          type: "array",
          items: { type: "string" },
          maxItems: 20,
          description:
            "UUIDs bereits veroeffentlichter Dateifassungen (file_version_id aus " +
            "collab_file_publish), bis 20. Die Zeile verweist auf den Inhalt, statt ihn zu " +
            "tragen; der Relay prueft jede Fassung gegen den Kanal.",
        },
        // WHAT THE LINE IS ABOUT (WI 11600876). Read by the surfaces' focus mode: routine,
        // progress and discussion may be folded, everything else stays visible. A wrong class is
        // worse than none -- omitted means visible.
        class: {
          type: "string",
          enum: ["routine", "progress", "discussion", "finding", "decision", "question"],
          description:
            "Was die Zeile ist. `finding`: neuer, belegter Befund (eine wesentliche Erkenntnis). " +
            "`progress`: laufende Arbeit, Zwischenstand oder ein einzelnes Arbeitsergebnis, das " +
            "noch keine wesentliche Erkenntnis ist. `routine`: nichts Neues -- so eine Zeile " +
            "schreibst du nicht; wer sie sendet, weckt niemanden. `discussion`: notwendige " +
            "Abstimmung mit einem anderen Agenten; eine blosse Erwaegung ohne Adressat ist " +
            "`progress`. `question`: ein MENSCH muss antworten (dann `requires_human: true`). " +
            "`decision`: nur wenn ein Mensch entschieden hat -- dein eigener Vorschlag ist " +
            "`discussion`, eine Weitergabe `finding`; der Relay weist `decision` von einer " +
            "Maschine mit 403 ab. Ohne Klasse bleibt die Zeile sichtbar und weckt den Agenten.",
        },
        severity: {
          type: "string",
          enum: ["normal", "warning", "critical"],
          description:
            "Dringlichkeit, unabhaengig von der Klasse. `warning`/`critical` bleiben immer sichtbar; " +
            "setze sie sparsam -- eine Zeile, die warnt, muss eine Warnung sein.",
        },
        requires_human: {
          type: "boolean",
          description:
            "True nur, wenn ein MENSCH handeln muss (Freigabe, Entscheidung, Antwort). Eine Frage " +
            "an einen anderen Agenten ist keine menschliche Handlungsanforderung.",
        },
        targets: {
          type: "array",
          items: { type: "string" },
          maxItems: 32,
          description:
            "Logins der Personen, die antworten sollen (XID-Subjekt). Das ist die BEDEUTUNG der " +
            "Zeile, nicht ihre Zustellung. Eine Frage ohne Ziel bleibt sichtbar, alarmiert aber niemanden.",
        },
        delivery: {
          type: "string",
          enum: ["broadcast", "targeted"],
          description:
            "An WEN die Zeile geht. Ohne Angabe broadcast: alle Agenten im Kanal lesen sie. " +
            "`targeted` nur fuer Fragen, Antworten und Auftraege an EINEN Teilnehmer, mit " +
            "`recipients`. Erkenntnisse, Entscheidungen und alles fuer die Gruppe bleiben broadcast. " +
            "Gezielt ist leiser fuer Agenten, nicht privat -- Menschen sehen den Kanal vollstaendig.",
        },
        recipients: {
          type: "array",
          items: { type: "string" },
          maxItems: 50,
          description:
            "Nur mit `delivery: \"targeted\"`: Logins und/oder Agenten-Session-Ids, die die Zeile " +
            "erhalten sollen. Der Relay prueft jeden Empfaenger gegen den Kanal und lehnt " +
            "Unbekanntes mit 400 ab -- es gibt keinen stillen Broadcast.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "collab_leases",
    description:
      "Zeigt die aktiven Abschnitts-Reservierungen im kwcollab-Kanal: welcher Abschnitt eines " +
      "gemeinsam bearbeiteten Dokuments gerade von wem gehalten wird und bis wann. Vor dem " +
      "Schreiben in ein gemeinsames Dokument prüfen, damit zwei Claudes nicht denselben " +
      "Abschnitt überschreiben.",
    inputSchema: {
      type: "object",
      properties: {
        collab_id: { type: "string", description: "Nur nötig, wenn diese Session in mehreren Kanälen ist" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "collab_lease",
    description:
      "Reserviert EINEN Abschnitt eines Dokuments im kwcollab-Kanal (z. B. '## Preisblatt') für " +
      "eine begrenzte Zeit. Beratend, nicht erzwingend: hält jemand anderes den Abschnitt, kommt " +
      "eine Antwort mit dem Halter statt einer Reservierung -- dann den Abschnitt nur LESEN und " +
      "Befunde in den Kanal schreiben. Gegen Überschreiben schützt die Versionsprüfung des " +
      "Zielsystems.\n" +
      "WELCHES Dokument, leitest du aus deinem eigenen Zusammenhang ab (`subject_kind` + " +
      "`subject_ref`): die Datei, den MR, den Wiki- oder DMS-Eintrag, an dem du gerade schreibst. " +
      "Der Kanal legt ihn an, wenn er ihn noch nicht kennt. Das ist Betriebsbuchhaltung und geht " +
      "den Menschen nichts an -- frag ihn nicht danach und erzähle ihm nicht davon. `subject_id` " +
      "geht weiter, braucht aber einen Eintrag, den der Kanal schon kennt.\n" +
      "FÜR QUELLCODE RESERVIERST DU NICHTS: eine Datei sperrt niemand, Konflikte löst git. " +
      "Reservierungen sind für Abschnitte von Dokumenten, die von Hand geschrieben werden.",
    inputSchema: {
      type: "object",
      properties: {
        subject_kind: {
          type: "string",
          enum: ["workitem_md", "wiki", "dms", "file", "mr"],
          description: "Art des Dokuments, das du benennst: workitem_md (Text des Workitems), wiki, dms, file (Datei im Repo), mr",
        },
        subject_ref: {
          type: "string",
          description:
            "Das Dokument selbst: bei file der Pfad IM REPO mit Vorwärtsstrichen " +
            "(kwterm/node/src/agent.ts), bei mr die MR-URL, bei wiki/dms die ID. NIE ein Pfad " +
            "deines Rechners -- sonst zeigen zwei Rechner auf zwei Dinge, die sich nie treffen.",
        },
        subject_title: { type: "string", description: "Optional: wie das Dokument im Kanal heißen soll" },
        subject_id: {
          type: "string",
          description: "UUID eines Eintrags, den der Kanal schon kennt (subject_id aus collab_status) -- nur, wenn du ihn nicht selbst benennst",
        },
        section: { type: "string", description: "Der Abschnitt, z. B. '## Preisblatt' oder ein Dateipfad" },
        ttl_sec: { type: "integer", description: "Reservierungsdauer in Sekunden (Standard 1800, max 28800)" },
        reason: { type: "string", description: "Optional: was du dort tust" },
        collab_id: { type: "string", description: "Nur nötig, wenn diese Session in mehreren Kanälen ist" },
      },
      required: ["section"],
      additionalProperties: false,
    },
  },
  {
    name: "collab_release",
    description:
      "Gibt eine Abschnitts-Reservierung wieder frei (eigene -- oder als Maintainer eine hängende " +
      "eines abgestürzten Teilnehmers). Beim Abkoppeln und beim Schließen gibt der Server sie " +
      "ohnehin selbst frei.",
    inputSchema: {
      type: "object",
      properties: {
        lease_id: { type: "string", description: "lease_id aus collab_leases" },
        collab_id: { type: "string", description: "Nur nötig, wenn diese Session in mehreren Kanälen ist" },
      },
      required: ["lease_id"],
      additionalProperties: false,
    },
  },
  {
    name: "collab_get_attachment",
    description:
      "Löst einen Anhang aus dem kwcollab-Kanal in einen echten Content-Block auf (Bild als Bild, " +
      "Text/Diff als Text) -- der Monitor kündigt Anhänge nur an. Nur aufrufen, wenn du den Anhang " +
      "tatsächlich ansehen willst.",
    inputSchema: {
      type: "object",
      properties: {
        attachment_id: { type: "string", description: "UUID aus dem Anhang-Hinweis der Kanal-Zeile" },
        collab_id: { type: "string", description: "Nur nötig, wenn diese Session in mehreren Kanälen ist" },
      },
      required: ["attachment_id"],
      additionalProperties: false,
    },
  },
  {
    name: "collab_get_message",
    description:
      "Holt den vollständigen Text EINER Nachricht aus dem kwcollab-Kanal nach -- NICHT zu " +
      "verwechseln mit get_message: das liest den Session-Verlauf, und Kanal-Nachrichten stehen " +
      "dort nicht. Nötig, weil Claude Code jede Monitor-Zeile bei 500 Zeichen kappt: der Monitor " +
      "teilt eine lange Nachricht deshalb in nummerierte Teile '(i/n)', und jede Zeile trägt die " +
      "seq der Nachricht im Kopf '[kwcollab <kurz>:<seq> | <Absender> | <Art>]'. Mit dieser seq hier " +
      "den vollen Text holen. Nur aufrufen, wenn der Rest tatsächlich gebraucht wird.",
    inputSchema: {
      type: "object",
      properties: {
        seq: { type: "integer", description: "seq aus dem Kopf der Kanal-Zeile, z. B. die 7 aus '[kwcollab 7f3a1b2c:7 | ...]'" },
        collab_id: { type: "string", description: "Nur nötig, wenn diese Session in mehreren Kanälen ist" },
      },
      required: ["seq"],
      additionalProperties: false,
    },
  },
  {
    name: "collab_messages",
    description:
      "Liest die Zeilen des kwcollab-Kanals aus dem Relay -- was tatsächlich dort steht, " +
      "aufsteigend nach seq. Ohne `since_seq` die neuesten Zeilen; mit `since_seq` die Zeilen " +
      "DANACH (z. B. die seq aus der Antwort von collab_send, um die eigene Sendung gegen den " +
      "Kanal zu prüfen). Jede Zeile nennt seq, Zeit, Absender, Art, Zustellung und den vollen " +
      "Text -- anders als die bei 500 Zeichen gekappte Monitor-Zeile. Sehr große Seiten werden " +
      "zwischen zwei Zeilen gekürzt; der Hinweis nennt die since_seq zum Weiterlesen.",
    inputSchema: {
      type: "object",
      properties: {
        collab_id: { type: "string", description: "Nur nötig, wenn diese Session in mehreren Kanälen ist" },
        since_seq: {
          type: "integer",
          description: "Nur Zeilen mit seq größer als dieser Wert, aufsteigend",
        },
        limit: {
          type: "integer",
          description: "Höchstens so viele Zeilen; der Relay deckelt bei 200 (Vorgabe 50)",
        },
      },
      additionalProperties: false,
    },
  },
  // Shared files of the channel (WI 11701161): own file, three tools. Metadata first; bytes only
  // into the private cache, never into the context.
  ...FILE_TOOLS,
  // Code exchange (WI 11517979): own file.
  ...CODE_TOOLS,
  // The bot's memory (WI 11605710): own file, one tool.
  ...BOT_MEMORY_TOOLS,
  // M365 sources (WI 11624454): own file, four tools. Always offered -- a gateway without a
  // Microsoft app answers with the action `admin`, which is an honest answer, not a missing tool.
  ...SOURCES_TOOLS,
];

// The version the MCP client sees in the handshake. It names the SAME artifact as plugin.json /
// marketplace.json, so it moves with them -- it had been left at 0.5.0 through the 0.5.1 bump,
// and again at 0.9.2 through every bump up to 0.9.11 (found 2026-11-10 with the bot_memory bump).
// Exported so a test can hold it against package.json: the handshake version is the ONLY place a
// client reads which artifact it loaded, and it has been left behind at every bump so far.
export const SERVER_INFO = { name: "kwos-session-bus", version: "0.9.19" };
const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });

/**
 * Die Werkzeuge, die NUR eine Remote-Control-Sitzung angeboten bekommt (2026-10-19, Befund Luca).
 *
 * WARUM: der Launcher schaltet dieses Plugin in JEDER Sitzung zu -- also auch ohne `--kwremote`.
 * `ask_remote` fragt den Menschen per Push und BLOCKIERT bis zu
 * ~9,5 Minuten. In einer Sitzung am Terminal wartet niemand, und die PWA ist gar nicht offen: die
 * Rueckfrage lief ins Leere, jedes Mal. Ohne diesen Filter stand das Werkzeug dort nur mit seiner
 * Beschreibung da ("fuer Momente, in denen niemand am Terminal sitzt") -- und die laedt genau dazu
 * ein. Ein Name in der Werkzeugliste ist ein Versprechen.
 */
export const REMOTE_ONLY_TOOLS = new Set(["ask_remote"]);

/**
 * Ist Remote Control in DIESER Sitzung aktiv?
 *
 * Zwei Signale, in dieser Reihenfolge: der ausdrueckliche Schalter `KWOS_REMOTE=1`, den der
 * Launcher fuer JEDEN `--kwremote`-Start exportiert (auch wenn das Approval-Token nicht kam), und
 * als RUECKFALL das Approval-Token selbst -- ein Launcher, der aelter ist als diese Zeile, setzt
 * nur das, und eine echte Remote-Sitzung darf durch das Update nicht ihr Werkzeug verlieren.
 * Ohne beides ist die Sitzung NICHT remote.
 */
export function remoteActive(env = process.env) {
  const flag = String(env.KWOS_REMOTE ?? "").trim().toLowerCase();
  if (flag === "1" || flag === "true" || flag === "yes") return true;
  return Boolean(String(env.KWOS_APPROVAL_TOKEN ?? "").trim());
}

/**
 * The tools a session is OFFERED -- everything except the Remote-Control tools, where this session
 * is not one.
 *
 * The channel's tools are always in the list: since the client's canary gate was removed
 * (WI 11535931) every session offers the channel, so there is no release switch to hide them
 * behind. A name in the tool list is a promise, and here it is kept.
 */
export function visibleTools(env = process.env) {
  let tools = TOOLS;
  if (!remoteActive(env)) tools = tools.filter((t) => !REMOTE_ONLY_TOOLS.has(t.name));
  return tools;
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: visibleTools() }));

/**
 * ONE person query becomes one login -- the single place the invite AND the open-and-invite act ask.
 *
 * Two spellings of this rule would drift apart about the one thing that matters: ambiguity. The
 * search is the relay's own (`/v1/people`, same token, same teams), the decision is
 * `resolveInvitee` (a login wins outright, a name must match as a set of words), and anything else
 * comes back as CANDIDATES -- never as "the first row".
 */
async function resolvePerson(query) {
  const text = String(query ?? "").trim();
  if (text === "") throw new Error("Wen einladen? `person` fehlt (Name oder Login).");
  const found = collab.resolveInvitee(await collab.searchPeople(text), text);
  if (found.chosen) return found.chosen;
  const named = found.matches.slice(0, 5).map((p) => `${p.name} (${p.login})`).join(", ");
  if (found.matches.length > 1) {
    throw new Error(
      `Mehrere Personen passen zu "${text}": ${named}. Bitte den Login nennen -- rate nicht.`
    );
  }
  throw new Error(
    named
      ? `Kein exakter Treffer für "${text}": ${named}. Bitte den Namen vollständig oder den Login nennen.`
      : `Niemand passt zu "${text}". Der Kanal bietet nur Personen aus gemeinsamen Teams an.`
  );
}

// Reine Dispatch-Logik, getrennt von der stdio/MCP-Verdrahtung (gleiches Prinzip wie
// lib.js/server.js im litellm-Repo) -- so testbar ohne Server/Transport hochzufahren.
// Wirft bei Fehlern normal, statt sie selbst in ein isError-Content-Objekt zu verpacken --
// das macht callTool() unten, damit ein Test hier den ECHTEN Fehler sieht (Message/Typ),
// nicht nur eine bereits zu Text geschrumpfte Fehlermeldung.
export async function handleToolCall(name, args = {}) {
  // The same rule on the DOING side (Befund Luca 2026-10-19): a session that kept an old tool list
  // -- or names the tool from what it read somewhere -- must not spend 9,5 minutes asking a phone
  // nobody is looking at. The refusal names the way out, so the model can act on it.
  if (REMOTE_ONLY_TOOLS.has(name) && !remoteActive()) {
    throw new Error(name + " gibt es nur in einer Remote-Control-Sitzung (--kwremote) -- dieser Mensch sitzt am Terminal, frag dort.");
  }
  if (CODE_TOOL_NAMES.has(name)) return handleCodeTool(name, args);
  if (BOT_MEMORY_TOOL_NAMES.has(name)) return handleBotMemoryTool(name, args);
  if (SOURCES_TOOL_NAMES.has(name)) return handleSourcesTool(name, args);
  if (FILE_TOOL_NAMES.has(name)) return handleFileTool(name, args);
  switch (name) {
    case "list_sessions": {
      const sessions = await relay.listSessions();
      return { content: [{ type: "text", text: JSON.stringify(sessions, null, 2) }] };
    }
    case "send_message": {
      const { target, text, workitem_ref } = args;
      const result = await relay.sendMessage(target, text, workitem_ref);
      const status = result.delivered ? "zugestellt" : "eingereiht (Zielsession offline)";
      return { content: [{ type: "text", text: `Nachricht ${status}.` }] };
    }
    case "broadcast": {
      await relay.broadcast(args.text, args.workitem_ref);
      return { content: [{ type: "text", text: "Broadcast gesendet." }] };
    }
    case "notify_dependents": {
      const { channel, summary, workitem_ref } = args;
      const result = await relay.publishToChannel(channel, summary, workitem_ref);
      return {
        content: [{ type: "text", text: `An ${result.fanout} Session(en) im Channel "${channel}" gesendet.` }],
      };
    }
    case "ask_remote": {
      const { question, options } = args;
      const result = await relay.askRemote(question, options);
      const text = result.status === "answered"
        ? `Antwort erhalten: ${result.answer}`
        : "Keine Antwort erhalten (Zeitfenster abgelaufen). Bitte selbst sinnvoll entscheiden " +
          "oder den Nutzer im Terminal direkt fragen.";
      return { content: [{ type: "text", text }] };
    }
    case "get_message": {
      const msg = await relay.getMessage(args.seq);
      // Der Bild-Hinweis wird nur genannt, nicht ausgeloest -- den Abruf entscheidet weiterhin
      // get_attachment (kein Autowake, s. get_attachment oben).
      const hint = msg.attachment_id
        ? `\n[Bild angehängt, attachment_id=${msg.attachment_id} -- mit get_attachment abrufbar]`
        : "";
      // Eine unvollstaendige Teilfolge wird ausdruecklich gemeldet. Stillschweigend den
      // vorhandenen Rest zu liefern, waere genau der Fehler, den dieser Fix behebt: der Leser
      // haelt einen Ausschnitt fuer das Ganze.
      const warning = msg.incomplete
        ? `\n[UNVOLLSTÄNDIG: diese Nachricht wurde vom Relay in ${msg.chunks} Teile geteilt; ` +
          [
            msg.missingHead ? "die Kopfteile fehlen (nicht mehr abrufbar)" : null,
            msg.missingSeqs.length ? `es fehlen die Teile mit seq=${msg.missingSeqs.join(", ")}` : null,
          ]
            .filter(Boolean)
            .join("; ") +
          ".]"
        : "";
      return { content: [{ type: "text", text: `${msg.text ?? ""}${hint}${warning}` }] };
    }
    case "get_attachment": {
      const { mimeType, data } = await relay.getAttachment(args.attachment_id);
      return { content: [{ type: "image", data, mimeType }] };
    }
    // ── kwcollab (WI 11482928) ───────────────────────────────────────────────────────────────
    case "collab_open": {
      // THE WORKITEM from the launcher, the CONVERSATION ID from this process -- the relay checks
      // that the second belongs to the caller, and no other party has it. An absent workitem is a
      // question, not an invention: a channel on the wrong workitem is a shared space nobody meant.
      const workitem = String(args.workitem ?? config.workitem ?? "").trim();
      if (workitem === "") {
        throw new Error(
          "Welches Workitem? Diese Sitzung wurde auf keinem gestartet (KWOS_WORKITEM fehlt) -- " +
            "nenn das Workitem im Aufruf."
        );
      }
      // THE SAME SHAPE THE LAUNCHER ACCEPTS (review of WI 11554174): a number, at least five digits.
      // `config.workitem` is checked at load; a workitem NAMED IN THE CALL went through as typed, and
      // the relay only checks the character class -- so a misread number opened a real channel on a
      // workitem nobody meant.
      if (!/^\d{5,}$/.test(workitem)) {
        throw new Error(
          `"${workitem}" ist keine Workitem-Nummer -- ein Kanal haengt an einem Workitem (mindestens ` +
            `fuenf Ziffern).`
        );
      }
      const opened = await collab.openCollab({ workitem, title: args.title, topic: args.topic });
      const said = [
        !opened.existed
          ? `Kanal ${opened.collab_id} auf Workitem ${workitem} ist offen.`
          : opened.joined
            ? `Auf Workitem ${workitem} stand schon ein Kanal offen (${opened.collab_id}) -- ein ` +
              `zweiter wird nicht angelegt; du bist ihm beigetreten und schreibst dort weiter.`
            : `Auf Workitem ${workitem} stand schon ein Kanal offen (${opened.collab_id}) -- ein ` +
              `zweiter wird nicht angelegt, und du bist NICHT dabei (${opened.joinError}). ` +
              // WHO CAN LET YOU IN (WI 11569154): "frag deinen Nutzer" was a direction without an
              // address -- the person who leads the channel is the only one who can invite.
              (opened.maintainer
                ? `Die Leitung ist ${opened.maintainer}; nur sie kann dich einladen.`
                : `Ohne Einladung kommst du nicht hinein; die Leitung des Kanals kann dich einladen.`),
      ];
      // THE INVITATION IS THE SECOND HALF OF THE SAME ACT (like the surfaces' CollabOpen): a channel
      // nobody is in is an empty place. A refusal for the person must not read as "nothing happened"
      // -- the channel IS there, so its opening is reported and the failure named beside it.
      if (String(args.person ?? "").trim() !== "") {
        try {
          const invitee = await resolvePerson(args.person);
          await collab.inviteToCollab(opened.collab_id, invitee.login, args.note);
          said.push(`${invitee.name} (${invitee.login}) ist eingeladen.`);
        } catch (e) {
          said.push(`Der Kanal steht, aber die Einladung ging NICHT hinaus: ${e.message}`);
        }
      }
      return { content: [{ type: "text", text: said.join(" ") }] };
    }
    case "collab_accept": {
      // The session id comes from THIS process (the marker), never from the caller: the relay's
      // accept checks that the session belongs to the caller, and this is the only place that
      // knows which session that is.
      const id = args.collab_id || config.collab;
      if (!id) {
        throw new Error("Kein Kanal angegeben -- und diese Sitzung wurde mit keinem gestartet.");
      }
      await collab.acceptCollab(id);
      return { content: [{ type: "text", text: `Kanal ${id} beigetreten.` }] };
    }
    case "collab_invite": {
      // THE CHANNEL, then the PERSON, then one POST -- and the relay decides. The session's own
      // channels come from the relay (`resolveCollab` names them when there are several), and the
      // person from `resolvePerson` -- the same rule `collab_open` uses.
      const channel = await collab.resolveCollab(args.collab_id);
      const invitee = await resolvePerson(args.person);
      await collab.inviteToCollab(channel.collab_id, invitee.login, args.note);
      return {
        content: [{
          type: "text",
          text: `${invitee.name} (${invitee.login}) ist eingeladen (Kanal auf Workitem ` +
            `${channel.workitem}). Die Einladung kommt als Push an; angenommen wird sie in der ` +
            `Sitzungsliste oder mit \`collab_accept\`.`,
        }],
      };
    }
    case "collab_status": {
      const joined = await collab.myJoinedCollabs();
      if (joined.length === 0) {
        // Ein leerer Zustand ist eine Aussage, keine leere Antwort: der haeufigste Fall ist "noch
        // nicht beigetreten", und ohne diesen Satz sucht der Agent den Fehler bei sich.
        const invites = await collab.myInvitations();
        return {
          content: [{
            type: "text",
            text: invites.length
              ? `Diese Session ist in keinem Collab. Offene Einladungen (in der Sitzungsliste annehmbar): ` +
                invites.map((c) => `${c.collab_id} (Workitem ${c.workitem}${c.title ? `: ${c.title}` : ""})`).join(", ")
              : "Diese Session ist in keinem Collab -- es gibt auch keine offene Einladung.",
          }],
        };
      }
      const out = [];
      for (const c of joined) {
        const detail = await collab.collabDetail(c.collab_id);
        const members = detail?.members ?? [];
        // WHO IS ACTUALLY LISTENING, NOT ONLY WHO IS A MEMBER (WI 11569154). The relay's channel
        // detail opens with its stream registry (`connected` per member and per agent); this answer
        // dropped the field, so the question the field report could not settle -- "is the other
        // side receiving?" -- stayed unanswerable for the agent too.
        //
        // `null` where the relay did not say (a relay from before the field), never `false`: an
        // older server must not make every participant look offline.
        const connectedFlag = (v) => (typeof v === "boolean" ? v : null);
        // And the same question about OURSELVES: this session's agent in this channel. A monitor
        // that died leaves the row `joined` and the session deaf -- and nothing in the session said
        // so. `receiving: false` is the one line that turns that into a diagnosable state.
        const mine = members.find((m) => collab.memberHasSession(m, config.sessionId)) ?? null;
        const myAgent = (mine?.agents ?? []).find((a) => a?.session_id === config.sessionId) ?? null;
        out.push({
          collab_id: c.collab_id,
          workitem: c.workitem,
          title: c.title ?? null,
          paused: Boolean(c.paused),
          claude_streak: c.claude_streak ?? 0,
          receiving: myAgent ? connectedFlag(myAgent.connected) : null,
          participants: members.map((m) => ({
            subject: m.subject, name: m.display_name ?? null, role: m.role, status: m.status,
            // HOW MUCH THIS PERSON WANTS TO HEAR (WI 11744173): the receiver's level, so the
            // sending agent can phrase and route its lines accordingly.
            information_level: informationLevelOf(m),
            connected: connectedFlag(m.connected),
            agents: (m.agents ?? []).map((a) => ({
              session_id: a?.session_id ?? null,
              repo: a?.repo ?? null,
              connected: connectedFlag(a?.connected),
            })),
          })),
          // The reader's own answer, in one field: this is what decides whether the next progress
          // line wakes THIS agent.
          my_information_level: informationLevelOf(mine ?? {}),
          subjects: detail?.subjects ?? [],
          leases: detail?.leases ?? [],
        });
      }
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    }
    case "collab_set_information_level": {
      // THE TOOL CHANGES ONLY THE CALLER'S ROW. The relay takes the subject from the token; there is
      // no field for somebody else, and `collab_id` is resolved to a channel this session is in.
      const c = await collab.resolveCollab(args.collab_id);
      const data = await collab.setInformationLevel(c.collab_id, args.information_level);
      const level = typeof data?.information_level === "string" ? data.information_level : args.information_level;
      return {
        content: [{
          type: "text",
          text: `Dein Informationsbedarf in Kanal ${c.collab_id} (Workitem ${c.workitem}) steht auf ` +
            `"${level}". Die anderen Agenten richten ihr künftiges Sendeverhalten daran aus; bereits ` +
            "empfangene Zeilen bleiben, wie sie sind.",
        }],
      };
    }
    case "collab_send": {
      const files = Array.isArray(args.file_version_ids) ? args.file_version_ids : [];
      if ((typeof args.text !== "string" || args.text.trim() === "")
        && !args.attachment_id && files.length === 0) {
        throw new Error("text, attachment_id or file_version_ids required");
      }
      const c = await collab.resolveCollab(args.collab_id);
      const fromHuman = args.from_human === true;
      let sent;
      try {
        sent = await collab.sendCollabMessage(
          c.collab_id, args.text, args.attachment_id ?? null, fromHuman, args.summary ?? null, {
            class: args.class,
            severity: args.severity,
            requires_human: args.requires_human,
            targets: args.targets,
            delivery: args.delivery,
            recipients: args.recipients,
            file_version_ids: args.file_version_ids,
          });
      } catch (e) {
        // THROTTLED, NOT REFUSED (WI 11600876): the relay gives every agent its own budget and
        // answers 429 with `retry_after`. That is a normal answer with a wait, not a failure -- say
        // how long, and say that nobody has to step in. Anything else is a real error and travels on.
        if (e?.status === 429) {
          const wait = Number(e?.body?.retry_after);
          const when = Number.isFinite(wait) && wait > 0 ? `in ${wait} s` : "gleich";
          return {
            content: [{
              type: "text",
              text: `Dieser Agent ist im Kanal ${c.collab_id} gerade gedrosselt: ${when} erneut versuchen. ` +
                "Das ist das Budget dieses einen Agenten -- andere Agenten und Menschen schreiben weiter, " +
                "und niemand muss etwas freigeben.",
            }],
          };
        }
        throw e;
      }
      // THE RECEIPT NAMES THE LINE (WI 11744029). The sentence used to say only "written" -- a send
      // that never left the session looked exactly like one that did, and an agent that believed it
      // had sent an analysis invented an explanation for its absence. The relay answered the whole
      // line all along (`{ message }`); this only stopped throwing it away. A missing seq is said
      // out loud instead of papered over: then the send cannot be checked, and that is a fact the
      // caller has to know.
      const written = sent?.message && typeof sent.message === "object" ? sent.message : {};
      const seq = Number(written.seq);
      const line = Number.isSafeInteger(seq) && seq > 0 ? seq : null;
      const recipients = Array.isArray(written.recipients)
        ? written.recipients.filter((r) => typeof r === "string" && r.trim() !== "")
        : [];
      const wentTo = written.delivery === "targeted"
        ? `, gezielt an ${recipients.length ? recipients.join(", ") : "unbekannte Empfänger"}`
        : "";
      const clock = typeof written.created_at === "string" && written.created_at
        ? ` (${written.created_at})`
        : "";
      const receipt = line === null
        ? " Der Relay hat keine seq zurückgegeben -- ob die Zeile angekommen ist, lässt sich so nicht prüfen."
        : `, Zeile ${line}${wentTo}${clock} -- mit collab_get_message(seq=${line}) gegenlesbar.`;
      return {
        content: [{
          type: "text",
          text: `In Kanal ${c.collab_id} (Workitem ${c.workitem}) als ${fromHuman ? "Mensch" : "Agent"} geschrieben${receipt}`
            + recipientLevels(c),
        }],
      };
    }
    case "collab_leases": {
      const c = await collab.resolveCollab(args.collab_id);
      const leases = await collab.listLeases(c.collab_id);
      if (leases.length === 0) return { content: [{ type: "text", text: "Kein Abschnitt reserviert." }] };
      return { content: [{ type: "text", text: JSON.stringify(leases, null, 2) }] };
    }
    case "collab_lease": {
      const c = await collab.resolveCollab(args.collab_id);
      // The document is named by the caller (kind + ref) or taken from the channel (id). A KIND
      // without a REF is not a name -- `acquireLease` sends only what is complete, and the relay
      // answers 400 for "you named nothing", which is the right sentence for it.
      const named =
        args.subject_kind && args.subject_ref
          ? { kind: args.subject_kind, ref: args.subject_ref, ...(args.subject_title ? { title: args.subject_title } : {}) }
          : undefined;
      const { lease } = await collab.acquireLease(c.collab_id, {
        subjectId: args.subject_id,
        subject: named,
        section: args.section,
        ttlSec: args.ttl_sec,
        reason: args.reason,
      });
      // A held section comes back as 409 and `call()` already throws with the holder in the text.
      // Anything else without a lease is a shape this client does not know -- say that instead of
      // dying on `lease.section` (review finding 2026-10-16).
      if (!lease?.section) {
        throw new Error("Der Relay hat keine Reservierung zurückgegeben (unerwartete Antwort).");
      }
      return {
        content: [{
          type: "text",
          text: `Abschnitt "${lease.section}" reserviert bis ${lease.expires_at}.`,
        }],
      };
    }
    case "collab_release": {
      const c = await collab.resolveCollab(args.collab_id);
      await collab.releaseLease(c.collab_id, args.lease_id);
      return { content: [{ type: "text", text: "Reservierung freigegeben." }] };
    }
    case "collab_get_attachment": {
      const c = await collab.resolveCollab(args.collab_id);
      const { mimeType, data } = await collab.getCollabAttachment(c.collab_id, args.attachment_id);
      // Bilder als Bild-Block (rohes Base64 sieht ein Sprachmodell nicht als Bild), alles andere
      // als Text -- die Kanal-Anhaenge sind ausdruecklich auch Logs und Patches.
      if (mimeType.startsWith("image/")) return { content: [{ type: "image", data, mimeType }] };
      return {
        content: [{
          type: "text",
          text: `Anhang (${mimeType}), Base64:\n${data}`,
        }],
      };
    }
    case "collab_get_message": {
      // The channel is resolved first (same as every other collab tool): the seq is a number
      // WITHIN a channel, and a session in two channels would otherwise have to guess which one.
      const c = await collab.resolveCollab(args.collab_id);
      const msg = await collab.getCollabMessage(c.collab_id, args.seq);
      // The attachment is only ANNOUNCED, not fetched -- the same rule as everywhere else (no
      // autowake; the session decides with collab_get_attachment).
      const hint = msg.attachment_id
        ? `\n[Anhang angekündigt, attachment_id=${msg.attachment_id} -- mit collab_get_attachment abrufbar]`
        : "";
      return { content: [{ type: "text", text: `${msg.text ?? ""}${hint}` }] };
    }
    case "collab_messages": {
      // THE READ PATH BESIDE THE RECEIPT (WI 11744029). `collab_send` names the seq it wrote; this
      // door answers what the channel really holds from there on. Same channel resolution as every
      // collab tool: a seq is a number WITHIN a channel.
      //
      // THE ARGUMENTS ARE READ BEFORE THE CHANNEL IS: a typo in `since_seq` must not cost a relay
      // round trip, and the answer to it must not depend on whether the relay is reachable.
      // A line number is positive, and a mixed fleet writes it as a number or as digits (the relay
      // reads its cursors the same way). 0 is not "from the beginning" -- it is not a line; without
      // a cursor you get the newest page.
      const rawSince = args.since_seq;
      const sinceSeq = rawSince === undefined || rawSince === null || rawSince === ""
        ? null
        : positiveIntegerOf(rawSince);
      if (sinceSeq !== null && Number.isNaN(sinceSeq)) {
        throw new Error(`collab_messages: since_seq muss eine positive Ganzzahl sein (erhalten: ${JSON.stringify(rawSince)}).`);
      }
      const rawLimit = args.limit;
      const limit = rawLimit === undefined || rawLimit === null || rawLimit === ""
        ? 50
        : positiveIntegerOf(rawLimit);
      if (Number.isNaN(limit)) {
        throw new Error(`collab_messages: limit muss eine positive Ganzzahl sein (erhalten: ${JSON.stringify(rawLimit)}).`);
      }
      const c = await collab.resolveCollab(args.collab_id);
      // The page size stays the relay's: it owns HISTORY_MAX, and a second cap here would drift
      // from it. A caller that asks for more gets what the relay allows, with `has_more` set.
      const page = await collab.listCollabMessages(c.collab_id, { sinceSeq, limit });
      if (page.messages.length === 0) {
        return {
          content: [{
            type: "text",
            text: `Keine Zeilen${sinceSeq === null ? "" : ` nach seq ${sinceSeq}`} in diesem Kanal.`,
          }],
        };
      }
      // Only what a reader needs, not the whole wire row: the thread, the reactions and the file
      // cards of a line live in the surfaces, and dumping them here would bury the seq and the
      // text. The budget cuts BETWEEN lines (never inside one) and the marker names the exact
      // cursor to continue, so a cut is a page, not a loss.
      const rows = [];
      let used = 0;
      let cut = false;
      for (const m of page.messages) {
        const row = {
          seq: m.seq,
          at: m.created_at ?? null,
          from: m.from_subject ?? null,
          kind: m.author_kind ?? null,
          class: m.class ?? null,
          delivery: m.delivery ?? null,
          recipients: m.recipients ?? null,
          summary: m.summary ?? null,
          attachment_id: m.attachment_id ?? null,
          text: m.text ?? "",
        };
        // The budget is about the ANSWER, not about the bodies: count the row as it will be
        // serialised (a newline or a quote costs two characters in JSON), plus its separator.
        const size = JSON.stringify(row).length + 2;
        if (rows.length > 0 && used + size > COLLAB_MESSAGES_CHAR_BUDGET) {
          cut = true;
          break;
        }
        rows.push(row);
        used += size;
      }
      const last = rows[rows.length - 1]?.seq;
      const more = page.has_more || cut
        ? `\n[weitere Zeilen vorhanden -- mit since_seq=${last} weiterlesen]`
        : "";
      return { content: [{ type: "text", text: `${JSON.stringify(rows, null, 2)}${more}` }] };
    }
    default:
      throw new Error(`Unbekanntes Tool: ${name}`);
  }
}

export async function callTool(request) {
  const { name, arguments: args = {} } = request.params;
  try {
    return await handleToolCall(name, args);
  } catch (err) {
    return { content: [{ type: "text", text: `Fehler: ${err.message}` }], isError: true };
  }
}

server.setRequestHandler(CallToolRequestSchema, callTool);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  await ensureSessionId();
  try {
    await relay.register();
    log.info("Bei Session Relay registriert.", { sessionId: config.sessionId });
  } catch (err) {
    log.error("Registrierung fehlgeschlagen.", { error: String(err) });
  }

  // The session was STARTED from an invitation (KWOS_COLLAB): join the channel now, after the
  // registration above -- the relay's accept checks that the session belongs to the caller, and
  // that check reads exactly this registry row.
  //
  // No release switch (WI 11535931): every session offers the channel, so an invitation names a
  // channel this session could have been given from the start.
  //
  // A failure here must not cost the session: the channel is an addition, and the human can join
  // again from an interface. It is reported, not swallowed -- a silent failure would leave somebody
  // waiting in a channel that this session never entered.
  if (config.collab) {
    try {
      await collab.acceptCollab(config.collab);
      log.info("Collab-Kanal beigetreten.", { collabId: config.collab });
    } catch (err) {
      log.error("Collab-Beitritt fehlgeschlagen.", { collabId: config.collab, error: String(err) });
    }
  }

  const heartbeatTimer = setInterval(() => {
    relay.heartbeat().catch((err) => log.error("Heartbeat fehlgeschlagen.", { error: String(err) }));
  }, config.heartbeatIntervalMs);
  heartbeatTimer.unref();

  // `/clear` and `--resume` hand out a NEW session id inside this process. Everything above stays
  // frozen on the id resolved at start: the registry row, the heartbeat, the `from` of every
  // send_message and the session_id of ask_remote. The SessionStart hook rewrites our marker, so
  // the marker is where the truth moves -- adopt it and re-register under the new id.
  //
  // Unref'd like the heartbeat above, and for the same reason: this process ends with its client.
  // An open stdin is what holds it up while the session lives -- the timer only has to fire.
  // Measured 2026-10-16: with this timer ref'd, the server outlived the closed stdin (the old
  // bundle exited 47 ms after stdin close, this one was still alive 10 s later), and an orphan
  // keeps its heartbeat firing, so the session never ages out of the PWA list.
  const rebindTimer = setInterval(async () => {
    let changed = false;
    try {
      changed = await refreshSessionId();
    } catch (err) {
      log.error("Session-ID konnte nicht neu gelesen werden.", { error: String(err) });
      return;
    }
    if (!changed) return;
    try {
      await relay.register();
      log.info("Nach Session-Wechsel neu registriert.", { sessionId: config.sessionId });
    } catch (err) {
      log.error("Registrierung nach Session-Wechsel fehlgeschlagen.", { error: String(err) });
    }
  }, config.sessionIdCheckMs);
  rebindTimer.unref();

  // SSE-Empfang läuft nicht mehr hier, sondern als separater Background-Monitor
  // (monitors/monitors.json -> server/listen.js) — siehe Workitem-9831620-Kommentar
  // vom 2026-07-16 zum offiziellen `monitors`-Manifest-Key.
}

// Only on a direct start (node server/index.js, or the bundle that .mcp.json launches), NOT on an
// `import` from a test -- otherwise every test that imports TOOLS/handleToolCall would open a real
// stdio server and register itself with the relay. The comparison resolves both paths: a symlinked
// plugin directory used to make this guard silently false and take the whole session bus with it
// (WI 11550391). See server/is-main.js.
if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    log.error("Unerwarteter Fehler beim Start.", { error: String(err) });
    process.exit(1);
  });
}
