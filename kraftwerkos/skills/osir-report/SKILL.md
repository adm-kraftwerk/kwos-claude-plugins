---
name: osir-report
description: Use when asked for a status update, progress report, steering-committee or weekly update, or an OSIR report (Objective / Status / Issues / Recommendations) — for management, a customer, or any reader who was not in the room. Triggers on "OSIR", "Statusmeldung", "status update", "where are we on X", "report this to management".
version: 1.0.0
allowed-tools: Read, Grep, Glob, Bash, ToolSearch
---

# OSIR Report

## What this is

A one-screen status report — **O**bjective, **S**tatus, **I**ssues, **R**ecommendations — built from the work already in your context. The reader is management: not in the room, two minutes to spare, deciding something. Write for them, not for the team.

**Do not interview the user first.** The calling context *is* the source. If invoked with an argument, treat it as the scope or the audience; otherwise report on the work of this session.

## The contract

Output exactly this shape. Every slot is required.

```
## Objective
<One sentence: the outcome being pursued — not the activity — with its metric in it.>
Target: <the deadline: a date, or a milestone that names when it is done>

## Status
**<ROT | GELB | GRÜN>** — <the one fact that decides the colour.>
- <Fact about where things stand, against the baseline. One line.>
- <… at most three lines in total.>
- <What changed since the last update.>

## Issues
1. **Aktiv | Risiko** — <root cause in one line; quantified impact in a second.>
2. <…>
3. <…>

## Recommendations
1. <Verb> <what> — <who>, <by when>. Ergebnis: <quantified>. [Alternative: <route B and what it costs>]
2. <…>
3. <…>
```

## Rules per slot

**Objective** — the outcome, phrased so someone who knows nothing about the project knows what "done" means. It carries all six of these, and an objective missing any of them is not finished:

1. **Outcome, not activity** — what is true when it is done, not what we do. "The portal is deployable", not "we bring the portal to spec-driven".
2. **Specific and unambiguous** — one reading only. No "improve", "support", "align", "enable".
3. **A clear metric** — a number, a count or a state that someone who was not in the room can check. If the metric does not exist yet, the objective names the measurement it needs and no number nobody collects.
4. **A firm deadline** — a date, or the named event that ends the work. `Target:` always carries it.
5. **Realistic yet ambitious** — inside the capacity that actually exists, outside the comfort zone. If it cannot be reached, say so; do not soften the objective to make it look reachable.
6. **Aligned with the broader goal** — the level above must recognise its own objective in this one.

Method is invisible to the reader: who builds it, with which tools, in which order — none of that belongs in the objective.

**Status** — opens with the health indicator, then at most three lines, one fact per line. It carries all six of these:

1. **Health first** — ROT, GELB or GRÜN, followed by the one fact that decides it. The colour judges the objective and its date, not the mood of the week; a deliverable that is due and absent is ROT even when everything else looks good.
2. **Against the baseline** — every number compared with where it started, not with yesterday. Progress is distance from the baseline, not from the last report.
3. **Outcomes, not effort** — what is true about the objective, not what was done. Commits, hours and cost are effort; they earn a line only when they explain an outcome.
4. **Hard data** — a number or a named state per line. "Significantly improved" is not a status, and a number without its measurement date is not one either.
5. **Slippage early** — a missed date appears in the update in which it is missed, with what it costs. No waiting for the milestone review to reveal it.
6. **Changes since the last update** — the last line says what moved, and says so when nothing moved.

**Issues** — at most three, fewest that tell the truth, most severe first. Each carries all six:

1. **Genuine blockers and high risks only** — never a deliberate design property doing its job, never a status item dressed as a problem.
2. **Root cause, not symptom** — name why it is so, not what it looks like. "The backlog is empty" is a symptom; "nothing new has been specified since the old work ran out" is the cause.
3. **Quantified impact** — a number or a named consequence: days, units, percent, or what becomes undecidable.
4. **Neutral, blame-free** — the issue is about the work, never about a person; no "nobody did", no attribution.
5. **Prioritised by severity** — the order is a judgement about cost to the objective, with the nearest hard date breaking ties.
6. **Active versus potential, labelled** — prefix each with **Aktiv** (true today) or **Risiko** (becomes true at a named date or event). A risk without its trigger date is not yet an issue.

Plain language: no ticket numbers, no requirement IDs, no internal module or system names, no bare acronyms.

**Recommendations** — exactly one per issue, same number, same order. Each carries all six:

1. **Mapped to its issue** — one recommendation per issue, same numbering. A recommendation that answers no issue means an issue is missing: add the issue instead.
2. **Opens with a clear action verb** — "Schreibe", "Entscheide", "Baue", "Verschiebe". No "es wäre sinnvoll, …".
3. **Names who acts** — a person or a team, never an unnamed "wir".
4. **Carries a target date** — a day, not "zeitnah".
5. **Offers options where a trade-off exists** — two routes with what each costs, not a wish.
6. **Quantifies the expected result** — what is true afterwards: a count, a state, a duration. "Ergebnis: 7 von 7 spezifiziert" beats "die Lücke ist geschlossen".

If nothing is pressing, write `- None` under Issues and `- None` under Recommendations. Never invent issues to fill the slots.

## Common failures

| What comes out | What it should be |
|---|---|
| Objective states the method ("done spec-first, test-driven") | Objective states the outcome; method is not the reader's concern |
| Objective with no target | `Target:` always filled — a date, or the milestone that ends the work |
| Objective with no metric, or one nobody collects | A checkable number or state; if it does not exist yet, name the measurement the objective needs |
| Objective nobody above recognises | State it so the next level up can see its own goal in it |
| Status: one line per delivered feature | ≤3 lines total, each about the objective |
| Status without a colour, or a colour nothing follows from | Health indicator plus the one fact that decides it |
| Status that reports effort ("20 commits, 77 USD") | What is true about the objective; effort only where it explains an outcome |
| A number with no baseline and no measurement date | Compare with the start, date every measurement |
| Slippage that first appears at the milestone review | Name it in the update in which it happens, with its cost |
| Four or more issues | Top three only; fewer is fine |
| Issue that restates a symptom | Name the cause — why it is so |
| Issue with no number and no named consequence | Quantify what it costs if nothing changes |
| Active and potential mixed in one list | Label each **Aktiv** or **Risiko**, risks with their trigger date |
| An issue that names a person | The work is the subject, never a person |
| Recommendations outnumber the issues, or answer none of them | Exactly one per issue, same numbering |
| Recommendation without an owner, a date or a result | Verb first, named owner, a day, and what is true afterwards |
| Recommendation that only restates the issue | The action that changes the state, not the desired state |
| A forced single route where two exist | Name both and what each costs |
| Ticket IDs, requirement IDs, internal names | Plain language an outsider follows |
| A closing "confidence note" or caveat paragraph | Drop it — soften the specific unverified claim, or leave that line out |

## Length

One screen. If it does not fit, cut Status detail first, then Issue detail — never the recommendations.

## Output

Print it in the terminal as Markdown so it can be pasted into a mail or a chat. Only if the user asks for a shareable page, publish it as a kw/OS artifact instead.
