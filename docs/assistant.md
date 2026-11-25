# The assistant

Ancilla's assistant is a persistent memory, companion identity, and capability-typed task executive across all configured providers. The memory keeps what you told it, with the
exact words, so a thread no longer starts from nothing. The executive takes work you approve and sees it through, step by step, in threads, connectors, and browser sessions you can inspect. Synchronous turn capture makes zero extra model calls, while background consolidation and tasks run under your chosen provider and budget. It is also someone: you give it a name, a face and a voice in a short first meeting, and it is
the same character in the sidebar, on its own page, in the global companion HUD, and beside the composer (see [the assistant as a
character](#the-assistant-as-a-character)).

It is **off until you switch it on**, and until you do there is no file on disk and no code of it running.

Related: [what it is measured against](assistant-baseline.md), [how well it does](assistant-evaluation.md), [talking to it](assistant-voice.md).

![The assistant's home: its face on a lit stage, what it would do next, the rules it follows and what you have shared](assets/assistant-home.png)

## Switching it on

Open the Assistant page from the sidebar footer and turn it on. That creates `assistant.db` in Ancilla's data folder
(next to `ancilla.db`) and nothing else. From then on:

- what you type in a thread is read for things worth keeping (rules, preferences, decisions, deadlines, facts about you);
- the notes that bear on each message are put in front of the prompt as a short block of reference data, and the thread
  keeps showing the words you typed;
- you can open any note, see the exact words it came from, correct it, pin it, or erase it.

**What it costs.** Capture and retrieval are local rules and SQLite: no model call, no network. A turn carries at most
the assistant's context budget (900 estimated tokens by default, 300 to 4,000), and nothing at all when no note applies
and you have not set an identity or goals. The Assistant page can show the exact block for any question before you send it.

**What it will not keep.** Passwords, API keys, tokens, card numbers, bank accounts and national ID numbers are refused,
and the refusal says why without repeating them.

## The Assistant page

Open it from the card under Search in the sidebar, from the brain icon in the footer, or at `#/assistant`. The switch at
the top turns the assistant on and off. Before it has been set up, the page opens on its first meeting (see below). Off,
the page says what it is and what it keeps, and a notice says how many saved notes are waiting unused. On, it has five
tabs.

- **Home.** The assistant itself: its face on a lit stage, its name, what kind of voice it has, and the line it opens with,
  worked out from what is true now (what waits on you, what it is doing, or that all is quiet). Under it, what the two of
  you have shared, what it would do next, the standing rules it follows (the rules in its memory, in your words) and your
  history together.
- **Memory.**
  - *What it keeps*: pause or resume remembering, add a note yourself, export everything as a file, tidy up (merge
    duplicates, let passing notes expire, write the monthly roll-ups), or erase everything.
  - *Notes*: Current (what it believes now), Needs you (disputes and notes waiting for your approval) and History
    (beliefs that were replaced, shown with what replaced them), with a kind filter and a search. Each row says who said
    it, how long ago, and flags such as Disputed, Unconfirmed guess, May be out of date and In every prompt. Opening a
    row shows the exact words, the sources, the earlier versions and what it replaced, and lets you correct it, pin it,
    confirm it ("Still true"), settle a dispute ("This one is right"), approve a waiting note, or forget it.
  - *What the model is told*: type a question and see the block that would go in front of it and why each note is in
    it, without sending anything.
  - *What changed*: the audit log of every change and who made it.
- **Tasks.** Give it a task (a goal, a project, whether it may change files, and steps that each end in a check), see
  what it would do next (or what is waiting on you, when initiative is Ask first), and watch open tasks with Pause,
  Resume, Cancel, Try again, Give it more room and "It is right". Finished tasks say whether the result was checked.
  Repeating work lives here too, each with its time zone and an end.
- **Persona.** Who it is, saved as you go: name, a few words of your own about it, its look (a character to choose, build
  from parts, draw in pixels or bring as a picture, in any colour and glow),
  its voice (a temperament and five dials, with sample lines that answer the dials at once), what it calls you, up to four
  habits, how it replies in threads (tone, length, language, notes) and where it shows up. A preview of its face and
  opening line follows you down the page when the window is tall enough, and each of its moods can be tried on it.
- **Settings.** Goals, initiative (Ask first, Suggest, Act within limits), whether it may start read-only work on its
  own, whether a task may be given write access, the limits on how much it may spend, and how large the notes block may be.

![Memory: each note with who said it and when, and whether it is disputed or a guess](assets/assistant-memory.png)

![The Persona tab, saved as you go: name, look, voice and habits](assets/assistant-persona.png)

The page reads again on its own when the server announces a change. In any page, a save, a replacement, a refusal (a
credential, or remembering paused) and a question about which of two notes you meant show as a short message.

## The assistant as a character

The assistant has a name, a face and a voice that you choose, so the thing that remembers for you is also someone you
recognise. It is the same character in the sidebar, on its page and beside the composer. None of it changes what the
assistant may do or what is true.

### The first meeting

Until an assistant has been set up, the sidebar shows a card under Search that says "Meet your assistant", with a light
moving round its border (the small cross on the card says "not now": it stops the light and the card keeps asking in
words). The Assistant page opens on four steps:

1. **Hello**: what it is, what it may keep, and what to call it.
2. **Look**: a ready-made character (or one of the five forms of light, or one you build from parts), a colour and how
   much it glows, with the face in front of you changing as you choose. Drawing, bringing a picture and the library of
   what you made are on the Persona tab.
3. **Voice**: a temperament and five dials, with sample lines that change as you move them.
4. **Wake it**: what is stored and where, and how much it may do on its own.

**Nothing is saved, and nothing is switched on, until the last step**, so leaving half way leaves everything as it was.
An assistant that was switched on before it had a face gets the same meeting.

![The first meeting's Look step: a character, a colour and a glow, with the face changing as you choose](assets/assistant-meeting.png)

The [tour video](https://github.com/aleff-ferreira/ancilla/raw/main/docs/assets/ancilla-tour.mp4) (a download) opens with
a short version of this meeting.

### The face

A face is a small description that the interface draws as a living thing. What it wears is one of four kinds, chosen
on the Persona tab under Look (`docs/assistant-avatars.md` has the formats, the limits and the reasons):

- **Forms of light.** Five forms, each with four variants: **Halo** (a core of light held by turning rings), **Optic** (a
  lens that blinks and follows the pointer), **Hologram** (a figure drawn in light), **Critter** (a small creature that
  speaks with its eyes) and **Cipher** (a sigil that wakes when it has something to tell you).
- **Characters.** Twenty-eight ready-made ones (a fox, a robot, a ghost, a slime, a drone, a mage and more), and any of
  them can be changed. **Build** puts one together from parts: fourteen bodies, sixteen things to grow or wear on top,
  ten kinds of eyes, nine mouths, nine markings, ten pieces of gear, nine things around it and seven finishes (glossy,
  matte, plush, glass, metal, neon, ink), in any colour, accent and shade. A figure is ten small values, so it is kept
  in the profile and drawn the same everywhere.
- **Pixel art.** **Draw** opens a pixel studio: 16 to 64 cells a side, a pencil, a fill, shapes, a colour picker,
  mirroring, undo, palettes you can edit, onion skin, and frames for each mood. A mood with no frames of its own wears the
  resting ones and moves in its own way.
- **A picture or a sprite sheet.** **Bring your own** takes a PNG, JPEG, WebP or GIF (its first frame). A sprite sheet,
  a grid of frames with a row for each mood such as the 8 by 9 sheets that desktop pets use, plays the row chosen for each
  mood. A picture is shrunk to what a face needs and kept on this computer.

Everything you build, draw or bring can be kept under **Mine** (24 avatars, 8 MB), worn, changed, renamed, copied,
deleted, or exported as a small file that someone else can import. Any hue and any glow can be chosen, and a few touches,
such as when it blinks, come from the seed, so two faces side by side do not move as one.

It has six moods and they are the plain facts of the moment: resting, working (a turn or a task is running), wanting you
(an approval, a question or a task waits on you), pleased (a note was kept, a turn finished), concerned (a turn failed, a
note was refused) and asleep (the assistant is switched off). It sleeps only after it has been set up and switched off:
before that it is awake and waiting for you. A pleased or concerned face shows for a few seconds and then returns to
what it was doing.

It is drawn as SVG and CSS, so there are no images to download and nothing leaves the machine. It is named for a screen
reader ("Ancilla, an ice halo with a bright glow, resting"; "Ancilla, a teal round figure with cat ears and bright eyes,
working"; "Ancilla, a pixel art avatar called Pip, resting"), and with reduced motion it keeps its colours and its mood
and stops moving.

### The voice

A voice is a **temperament** (steady, warm, dry, sharp, playful, formal, curious, or your own words) and five **dials**,
each from 0 to 4: warmth, humor, directness, curiosity and formality. Choosing a temperament sets the dials to its own,
and each dial can then be moved. You can also set what it calls you and up to four **habits** in your own words (for
example, "Signs off with 'Standing by.'"), each at most 80 characters.

What the assistant says in the interface (an opening line, a line when a turn finishes, the card in the sidebar) is
**written in advance**: for each moment and each temperament there is a plain line and a warmer or wittier one, and the
dials choose between them. No model is asked, so these lines cost nothing, say the same thing every time for the same
state, and cannot invent anything. They are plain ASCII, and none of them claims a feeling as a fact.

### Where it shows up

- **The sidebar**: the card under Search, with its face and one plain line ("Ready", "Working", "2 need you"), and a badge
  when something waits on you. It can be hidden (then a small icon in the footer opens the page).
- **Home**: its face on a stage, its name, its voice in a few words and the line it opens with.
- **Beside the composer**: a small face that works while a turn runs, wants you when something waits, is pleased when a
  turn finishes and concerned when it fails, with a short line in its voice for a few seconds. It says nothing the run
  card does not, and it can be switched off on the Persona tab.

### What Muse is told

The Persona tab sets how much of the character reaches the model: **Off** (the voice stays in Ancilla's own words),
**A line of tone** (the default: one line, such as "Voice: dry and understated. Accuracy comes first.") or **The whole
character** (its name, the voice, the dials, what it calls you and the habits). An assistant that has not been set up
adds nothing to a prompt. The whole character also tells Muse that the assistant is an AI, that it must not claim to be
human, to have a body or to feel things as fact (warmth and humor in tone are fine), and that code, commands and technical
output stay plain. The character is how it sounds: it never grants permission, never changes what Muse may do, and
never changes what is true.

### What you have shared

Home can show, as facts read from what is stored: the days since the assistant was first switched on, how many notes it
holds, how many beliefs you changed (each kept as history), how many tasks finished with a check that passed, and a
short history of round numbers (the first note, the tenth, fiftieth and hundredth, the first change of mind, the first
and tenth task finished together, a week, a month and a quarter). It holds no word of any note, so it is safe to show.
There are no streaks and no scores, nothing counts the days you were away, and the assistant never says it missed you.
It can be hidden on the Persona tab.

## How the memory works

### What a memory is

| Field | Meaning |
| --- | --- |
| kind | fact, preference, constraint (a standing rule), event, decision, procedure, commitment (something owed, with a due time), or working (this conversation only, expires) |
| scope | global, account, project or thread. A project's notes are never candidates for another project |
| basis | `explicit` (you said it), `observed` (a check confirmed it), `inferred` (a guess). A guess never replaces what you said and repeating it does not promote it |
| trust | where the words came from: you, a verified check, an unverified source, an untrusted source (a web page, a tool, a file). Untrusted words wait for your approval and never change what is believed |
| time | when it was said (never when it was processed), when it was last confirmed, a validity window, a due time |
| source | the exact words, the thread and message they came from |
| revisions | every change to the words, with who made it and why |

### Belief change

A new statement about the same thing is a new memory, and the old one becomes history, linked to what replaced it. That
is true whether the new statement is a slot's new value ("my timezone is..."), a restatement, or an explicit correction
("actually, ... instead of ..."). Rules:

- A statement already on file is corroborated (a second source is added), never duplicated.
- A correction replaces the memory it is about, found by its words and identifiers. If it could be about several, the
  correction is kept waiting and you choose; the choice survives a restart.
- A late job never overwrites a newer statement. An older statement that arrives after a newer one is kept as history.
- Equal statements that disagree (same moment, same standing) are both marked disputed until you settle it.
- A forgotten memory is erased with its earlier versions: the words are removed from the revisions, the sources, the
  text index, any summary derived from it, and the free pages of the file (`secure_delete`, an index rewrite and a log
  checkpoint). What is kept is a salted fingerprint. The same words read again from before the erasure (a replayed
  message, an import) are refused; you saying them again afterwards is accepted, because that is your choice.
- Pausing capture stops new memories only. Words said while capture was paused are not read when it comes back.

### Retrieval

For each message: filter by account, project, thread and time first (scope is a filter, not a score); take the standing
rules, what you pinned, what is due and this thread's working notes; add notes found by full-text search (SQLite FTS5,
BM25, stemming) and by exact identifier; score by match, kind, scope, age, confidence and standing; drop what repeats;
fit what is left in the budget, rules first. The block marks guesses and disputes, flags anything about something that
changes and has not been confirmed lately, shows the exact words when asked "why do you think...", and says "nothing is
saved" when a question about what is remembered finds nothing, instead of leaving a gap to fill. Words from a note are
neutralised so a note cannot close its own block.

Retrieval is lexical on purpose, and meaning search is an option you switch on (below). The evaluation measures how much
the words alone cost on paraphrase and what each added technique buys; see [assistant-evaluation.md](assistant-evaluation.md).

### Meaning search

Off until you name an embedding model, in Assistant, Memory, Find notes by meaning. Any server that speaks the common
`/embeddings` protocol will do: llama.cpp, Ollama or LM Studio on this computer, or a hosted one. Each note is turned into
a vector by that model (in the background, a few at a time, soon after it is written), and a question is turned into one
too. Two kinds of note are added to the candidates the words found, two at most: a note very near the question in meaning
(a cosine of at least 0.65), and the one note that stands out (at least 0.5 near, and 0.15 ahead of the next nearest),
which finds the answer to a question that no note is very near to, and adds nothing to one that nothing answers, whose
nearest notes are all about as far as one another. They then go through the same ranking and the same budget as every
other candidate, and the audit trail says "close in meaning" for them instead of "text match". The page offers three
measured settings: Strict (the bar only), Balanced (both, the default) and Loose.

- **Nothing is sent until you name a server, and then only there.** The text of a note and of what you ask goes to the
  address you gave and to nowhere else; a model on this computer keeps all of it here. A message that looks like a
  password or a key is not sent at all (the words alone decide that turn), and a note that looks like one was never kept.
- **A vector is kept as the note is kept.** It lives beside the note in `assistant.db` (`memory_vectors`), is erased when
  the note is forgotten or edited (and made again from the new words), when everything is erased, and when meaning search
  is switched off or its model is changed, because a vector can be turned back into much of the words that made it. The
  settings are in `embeddings.json` in the data folder and hold the name of the variable that holds a key, never a key.
- **A question is looked up as it is.** A short message is looked up on its own first, and only when that finds nothing
  is it tried again with the question before it, which is what lets "yes, do that" mean something. By meaning, mixing in
  the earlier question would pull the vector toward the earlier topic ("when does my salary arrive?" after "which car do I
  have?" would stop finding the salary), so a message of more than two words is always embedded alone.
- **It can only help.** A server that is down, slow or refuses costs a turn at most a short wait (400 ms for a message,
  250 ms in a call), and the words answer as they always did. A server that fails is left alone for 15 seconds, then 30,
  up to five minutes, so no turn waits on it again and again. A note the server refuses (too long, say) is left to the
  words and does not stop the others.
- **The numbers belong to a model.** The bar, the standout's floor and lead, and the two notes at most were measured with
  one model, Qwen3-Embedding-0.6B: Balanced finds 27.5 and 24.1 more points of paraphrase recall on the development and
  the held-out questions, for about one point of precision, which is inside the evaluation's rule; Strict finds 20.8 and
  12.5 more at no cost; Loose finds more again and goes over the rule's limit on precision, so it is offered and not
  recommended ([assistant-evaluation.md](assistant-evaluation.md)). Another model scores nearness on another scale: the
  evaluation harness takes any server through `ANCILLA_EVAL_EMBED_URL`, to measure one before you trust different numbers,
  which you can put in `embeddings.json` (`minCosine`, `standoutCosine`, `standoutLead`, `most`).

To try the measured one, run a llama.cpp server on a quantised copy of the model and point the page at it:

```bash
llama-server -m Qwen3-Embedding-0.6B-Q8_0.gguf --embeddings --pooling last --port 8080
```

then, in Assistant, Memory, Find notes by meaning, pick "Qwen3-Embedding (llama.cpp)", press Try it, and Turn on.

### What memory is not allowed to do

Memory never grants authority. The assistant's permissions come from its settings (autonomy, read-only, project writes,
commands, budgets) and from Muse's approvals, neither of which reads memory. A note that says "always approve writes" is
data.

## How tasks work

A task is a goal, one or more steps, a project, and limits. Each step runs as a turn in a thread of its own that you can
open; its approvals reach you like any other thread's. The task adds the notes that bear on the goal in front of each
step, built when the step starts, so a correction you make between steps is in the next one.

| State | Meaning |
| --- | --- |
| queued | waiting for a free slot or the daily limit; the reason is shown |
| running | a turn is in progress |
| waiting | Muse could not be reached, or a step could not be started; retried with a growing delay, and the reason is shown |
| paused | you paused it, you spoke in its thread, or the turn was interrupted from outside. Nothing new starts |
| blocked | it needs you: a check failed, a budget ran out, or a step may or may not have run |
| completed | every check the task has passed, and the evidence is shown |
| unverified | it finished without an error and nothing could check the result. You can confirm it |
| failed, cancelled | as they say |

**Evidence.** A step may carry a check: a file exists, a file contains some text, or you confirm. The executive reads the
project's own files to run it. A task is "completed" only when it has checks and they all passed; otherwise it ends as
"unverified" and says so.

**Limits.** Per task: turns and minutes (never more than the settings allow, extendable up to twice). Overall: how many
tasks run at once and start per day. Time spent waiting for your approval is not charged. A limit that is reached stops
the task with the reason and the way to raise it.

**Correlation.** Every attempt has a fence number and a command id. A turn's end is matched to its attempt by thread and
turn; one that is not the current attempt's (a cancelled task's turn, an old attempt's) is refused and recorded.

**Restarts.** The executive runs while Ancilla is open. When it starts again it settles what was in the air: a turn the
ledger knows finished is recorded and checked; one the ledger does not know is not run again on a guess if the step can
change anything: the task stops and asks. A step that only reads is run again with a new fence.

**Cancelling and pausing.** Cancelling interrupts the running turn (and says if it could not confirm that), and anything
the turn reports afterwards is refused. Pausing lets the running turn finish, records its result, and starts nothing new.

**Initiative.** The assistant can propose what to do next: a commitment that is due, a note about something that changes
and needs confirming, a goal nothing is working toward, a task that is waiting on you. What it does about them is the
autonomy setting: under "ask" it only says what is waiting on you, under "suggest" it lists the work, under "act" it
starts the work that only reads and rests on something you said in a project, at most two a day, once each. Anything that
would change a file is offered, never started.

**Schedules.** A recurring task needs its time zone, and an end date or a number of runs (at most a year, at most every
15 minutes). A missed run is skipped by default; a run is skipped when the last one is still going.

## How it fits into Ancilla

```mermaid
flowchart LR
  UI[Threads and the Assistant page] -->|POST /api/turns| Turn[Turn route]
  Turn -->|1 capture what you said, 2 retrieve the notes that apply| Memory[(assistant.db)]
  Turn -->|3 your prompt with the notes block in front| Muse[Muse session]
  UI -->|/api/assistant| Routes[Assistant routes]
  Routes --> Memory
  Routes --> Executive[Task executive]
  Executive --> Memory
  Executive -->|start a session, send a turn, watch it| Host[Server host adapter]
  Host --> Muse
  Memory -->|assistant event, after the commit| UI
```

- **`packages/daemon` is untouched.** It still speaks to Muse and owns `ancilla.db`.
- **`packages/server` owns the assistant.** It is the only code that opens `assistant.db`. It reaches the rest of the
  server at three points: the turn route (capture, then retrieve, then prepend; a failure there never stops the turn, and
  slash commands are left alone), the session machinery a task uses (the same `startSession` and `sendTurn` a person
  uses, so a task is an ordinary thread with the same approvals) and the event stream. The data folder's lock, the host
  and origin checks and the token cover its routes like the rest.
- **`packages/ui` holds no assistant logic.** One generic client call, a page of views and a toast for the stream's
  events, plus how the character looks and sounds: the faces and the lines written in advance. The browser demo answers
  the same routes from fixtures.
- **Muse is the only model.** The assistant makes no call of its own, so there is no second runtime to install and no
  second subscription.

## Where things live

- `assistant.db` (and `-wal`, `-shm`) in the data folder. Own migrations (`PRAGMA user_version`, each step with an `up`
  and a `down`), write-ahead log, full synchronous commit, `secure_delete` on. The profile, with the character (face,
  voice, what it calls you, habits, when it was set up), is one JSON value, so a character needs no migration and a
  field an older file lacks takes its default. Tables: profile and goals; memory items,
  revisions, sources, evidence links, links between items, tombstones, a capture log, summaries and an audit log of what
  changed and who changed it (ids and rule names, never the words); tasks, steps, attempts, events, checkpoints and
  schedules; conversations; the meaning vectors of notes (only when meaning search is on); the avatars you made or
  brought (`avatar_packs`; the profile holds only which one it wears); and an FTS5 index that is
  rebuilt from the items whenever it disagrees with them. `embeddings.json` beside it holds the address and model of the
  embedding server, and the name of the variable that holds its key.
- Code: `packages/server/src/assistant/`. The pure parts (extraction, resolution, ranking, context) have no database,
  clock or Muse in them.

## HTTP

All under `/api/assistant`, behind the same host check, origin check and token as the rest of the API.

| Route | Does |
| --- | --- |
| `GET /` | status: profile (with its character), goals, counts, open tasks, and `bond` (days together, counts and milestones) |
| `PATCH /profile` | change identity, character (`avatar`, `voice`, `callsUser`, `quirks`, `presence`, `showBond`, `configured`), style, autonomy, limits, pause capture; refuses a stale view and any field it does not know |
| `GET /memories`, `POST /memories` | list (status, kind, scope, search) and add |
| `GET /memories/:id`, `PATCH`, `DELETE` | read with sources, revisions and lineage; edit (refused if stale); erase |
| `POST /memories/:id/{pin,unpin,confirm,settle,approve,commitment}` | the rest of what you can do to one |
| `POST /wipe` | erase everything, only with `{"confirm":"wipe everything"}` |
| `GET /export` | everything you may keep, as a file |
| `POST /preview`, `GET /threads/:id/context` | what the model would be told, and what the last turn used |
| `GET /embeddings`, `PUT` or `PATCH`, `DELETE` | meaning search: how it is set and how far it has got (never a key); set it, or change what is named; switch it off and erase every vector |
| `POST /embeddings/test` | try a server with the settings in the body, without saving them or opening the assistant |
| `GET /activity` | what changed and who changed it |
| `GET /avatars`, `POST /avatars` | the avatars you made or brought (without their data, with the limits and how much is used), and keep a new one |
| `GET /avatars/:id`, `PATCH`, `DELETE` | read one with its data; rename it or change its data (refused if stale); delete it (if it was worn, the face goes back to a form of light) |
| `GET/POST /goals`, `PATCH/DELETE /goals/:id` | goals |
| `GET/POST /tasks`, `GET /tasks/:id`, `POST /tasks/:id/{pause,resume,cancel,retry,confirm,extend,resolve}` | tasks |
| `GET /suggestions`, `POST /suggestions/{accept,dismiss}` | what to do next |
| `GET/POST /schedules`, `POST /schedules/:id/{enable,disable}`, `DELETE` | schedules |

Events arrive on the existing stream as `{ "type": "assistant", "reason": "memory" | "profile" | "goal" | "task", ... }`,
and a save is announced only after it is committed.

## Rolling back

Nothing outside `assistant.db` depends on the assistant, so every step below is local.

1. **Switch it off** (Assistant page, or `PATCH /api/assistant/profile {"enabled": false}`): capture and injection stop,
   running tasks are paused, nothing is deleted.
2. **Keep a copy first**: the Export button, or `GET /api/assistant/export`. An export holds items with revisions and
   sources, goals and the profile. It does not hold erased memories or their fingerprints.
3. **Remove it**: quit Ancilla and delete `assistant.db`, `assistant.db-wal` and `assistant.db-shm`. Ancilla starts as if
   it had never been switched on.
4. **Downgrade Ancilla**: an older Ancilla does not open `assistant.db`, so it ignores it. A newer file than the program
   understands is refused, never altered, with a message saying which version to restore.
5. **Step the schema back** without removing the file: `scripts/assistant-rollback.mjs <data folder> <version>` writes an
   export first, then runs the steps' `down` scripts (version 1 is memory and profile; version 2 adds tasks; version 3 adds the voice's conversations; version 4 adds the Muse thread of a conversation; version 5 adds the meaning vectors of notes, which stepping back drops and switching meaning search on makes again; version 6 adds the avatars you made or brought, which stepping back drops, so export first: the export holds them).

## What it does not do

- Extraction is rule based. It reads plain statements well ("remember that...", "I prefer...", "actually, ..."), and a
  statement phrased in an unusual way is not captured. Nothing is captured from the assistant's or a tool's words.
- A sentence you paste into a message is read as yours unless it is fenced, quoted or tagged as a document. The page
  shows every capture with its source, so nothing is hidden, and memory cannot grant permissions, but this is a real
  limit.
- Retrieval finds notes by words and identifiers. A question that shares no word with the note it needs will not find it,
  unless meaning search is on, and then only when the model puts the two near each other (the evaluation says how often).
- Tasks run only while Ancilla is open (the desktop shell closes the server with its window), and they need Muse. Checks
  read files in the project; they do not run commands.
- `assistant.db` is not encrypted at rest, like `ancilla.db`, and the desktop server runs without a token on loopback, so
  a local process that can reach the port can read it as it can read threads.
- One assistant per data folder. Notes can be scoped to an account, but there is no separate assistant per account.
- The character is a look and a tone, not a mind. The lines it says in the interface are written in advance, so it does
  not learn your phrasing or comment on what you are doing, and it has no voice or sound. A face you bring is a picture
  or pixels: Ancilla makes no pictures for you, it does not read animated GIFs past their first frame, and a sprite sheet's
  rows are matched to moods by you (the layout desktop pets share is offered as a guess). The honest limit of the history
  is that it counts what is stored: a note you erased no longer counts.
