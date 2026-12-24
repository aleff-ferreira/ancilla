# Emergence evaluation

Does the Orchestrator answer better than its members' separate analyses pooled together, and better than its best
member? Every arm runs on the same tasks, each scored by code against exact ground truth.

| Arm | What runs |
|---|---|
| `single` | One member answers alone. |
| `lead` | The Lead model answers alone: the control when the Lead is stronger than the members. |
| `pooled` | The three members answer alone; answers are combined by per-item majority. This is the "sum of the parts". |
| `engine` | Ancilla's Orchestrator runs the team (`--engine name=path/to/packages/daemon/dist`, repeatable to compare builds). |
| `... alone` | What each member had in the same `engine` run, with the same tools, before anything was settled. |

`--team` picks the preset in `arms.mjs`: `weak` (three fast members and a fast Lead), `mixed` (the same members,
a reasoning Lead) or `expert` (two weak members, one strong one, a weak Lead).

Tasks (`tasks.mjs`), the first three seeded so that fresh seeds are a held-out set:

- **audit**: find every non-compliant service under dated, amended rules, including a transitive dependency rule
  and a cap decided over the whole inventory. Scored by F1.
- **puzzle**: a logic puzzle with exactly one solution. Scored by cells.
- **ledger**: exact per-department totals over 70 lines with exclusion rules. Scored by departments exact.
- **arc**: find the rule behind a few worked examples and apply it. Needs a clone of
  [ARC-AGI-2](https://github.com/arcprize/ARC-AGI-2): `--tasks arc --arc-dir ARC-AGI-2/data/evaluation --seeds 0-119`.
  Scored exact or not.

Run from the repository root after `npm run build --workspace @ancilla/daemon --workspace @ancilla/server` (the
server's build holds the sandbox for programs that agents write; without it they answer in words only):

```sh
node scripts/emergence-eval/run.mjs --team weak --tasks audit,puzzle --seeds 101-106 \
  --arms single,pooled,engine --engine current=packages/daemon/dist
```

By default the models run through the `claude` command (`-p`, tools off). To use your own models, point it at any
OpenAI-compatible server and name the models in a team file:

```sh
node scripts/emergence-eval/run.mjs --backend openai --base-url http://127.0.0.1:8080/v1 \
  --team-json '{"lead":{"label":"qwen3-32b","model":"qwen3-32b"},"members":[{"label":"qwen3-14b","model":"qwen3-14b"},{"label":"gemma-3-12b","model":"gemma-3-12b"},{"label":"llama-3.3-8b","model":"llama-3.3-8b"}]}'
```

`label` is the model name the engine sees (it picks roles and cross-family checks from it); `model` is what
answers. Replies are cached in `.emergence-cache/` by their exact input, so a rerun pays only for prompts that
changed. `--out results.json` keeps every row; `--trace-dir` keeps every prompt and reply.

## What it showed for 1.2.0 (24 December 2026)

### Puzzles, without a project

All 120 public evaluation puzzles of ARC-AGI-2, with three different hosted models: a strong one that is also the Lead,
its predecessor, and a small one. The last column is a control: the strong model three times instead of three models,
settled in the same way.

| Puzzles | Orchestrator | Strong member alone | Second | Small | Strong model three times |
|---|---|---|---|---|---|
| The first 16, used while building it | 15 | 13 | 11 | 5 | not run |
| 80 more, looked at between versions | 70 | 65 | 50 | 24 | 68 |
| The last 24, new to it | 20 | 20 | 15 | 11 | 20 |
| All 120 | 105 | 98 | 76 | 40 | |

- **Where agents agree, they are right.** When the strong member and another reached the same grid separately, it was
  right in 69 of 70 puzzles, with no further call.
- **The gain comes from settling where they differ.** On those 50 puzzles the team solved 36, the strong member alone 30.
  In all, the team solved as many puzzles as had at least one member right. It solved 5 that no member had right, and
  lost 5 that one had.
- **The gain is small.** The team solved 8 puzzles that its strong member missed and missed 1 that it solved. Without the
  first 16 that is 6 to 1 (one-sided sign test, p = 0.06), and on the last 24 there was no difference.
- **It is not the mix of models that makes it.** The strong model three times, settled in the same way, did about as well
  (88 against 90 of 104) with a third of the tokens. Whether different models gain more when none of them is clearly the
  strongest was not measured.
- These puzzles are public, so models may have met them in training. Compare the columns with each other, not with
  published scores.

### Repairs, in a project

Small Python projects with documentation, several modules that do not do what it says, and no tests; graded with hidden
tests. The same team and the same three projects before and after, all repaired completely in every run:

| | 1.1.0 | 1.2.0 |
|---|---|---|
| Time | 12 to 21 minutes | 3 to 7 minutes |
| Tokens written | 161,000 to 185,000 | 38,000 to 84,000 |
| Run ends as | partial | completed |

On projects that were new to the team when it ran, once each:

| Members | Broken modules | Orchestrator repaired | Each member alone |
|---|---|---|---|
| Strong (also the Lead), small, older small | 69, in 17 projects | 65, and broke 1 | 65, broke 1 / 60, broke 3 / 49, broke 7 |
| Small (also the Lead) twice, older small | 32, in 6 projects | 30 | 30 / 30, broke 1 / 23, broke 1 |

The 6 projects of the second row, and the first 6 of the other 17, ran with earlier wordings of the settling rules.

- **The team does as well as its best member, and here no better.** The strong model alone would have saved you the rest
  of the tokens. What the team adds is that you need not know which member will do best, and that what only weaker
  members break does not reach the result.
- **What it missed, no document says.** The four modules it did not repair in the 17 projects have one bug in common: how
  many guesses a game allows. Every answer names that point and asks. The module it broke was a real mistake: it took
  over a changed error message. In six replays of that run it corrected it each time.

What the settling step can do shows when it starts from a version that is wrong. The versions that the agents had made in
28 recorded runs were handed to a settling agent again. They differ in 50 modules:

| It starts from | Right before settling | Right afterwards |
|---|---|---|
| the strongest agent's version, as in a normal run | 46 | 47 |
| the version with the most mistakes | 4 | 46 |

The rest, in both rows, are four modules where the documents leave the point open: a default, a limit, an error type, and
whether `-1` is a number. The answers name each of them and say what to change. What helped in the wording: look for
differences from each change, not from each file; count error messages as behaviour; decide by what the documents
describe even if no sentence names the case; and where a point stays open, keep what works in the original. Telling the
agent to build inputs mechanically as well took a sixth longer in 14 of the runs and was no better. These cases served
to work the rules out, so expect less on new ones: in the 17 new projects, the strong member had 28 of 32 contested
modules right, and so had the result. The 28 runs come from 23 projects.

### Limits

- One provider's models only. Teams of models from different providers, where members are more alike in strength and
  less alike in their mistakes, were not measured.
- On ordinary tasks a strong model alone is at its ceiling: on 46 mixed reasoning questions the team had 36 right, its
  members 35, 35 and 32. A team pays off on hard tasks, with weaker members, or where a mistake costs more than the
  tokens.
- Members' own results come from inside the team's runs. A strong model working alone in a project with the same tools
  was not run as a separate arm.

## What it showed for 1.1.0 (23 December 2026, seeds 101-106)

Mean score from 0 to 1. The fast members were one small hosted model with reasoning off; the strong member
was a newer small model.

| Team | Tasks | Orchestrator | Members' answers voted | Best single model |
|---|---|---|---|---|
| Fast members, fast Lead | 6 audits | 0.98 | 0.81 (3 samples), 0.83 (7 samples) | one member 0.82 |
| Fast members, reasoning Lead | 6 audits | 0.99 | 0.83 | the Lead alone 0.98 |
| One strong member, weak Lead | 6 ledgers | 0.96 | 0.00 | the strong member 0.92 |
| Fast members, fast Lead | 6 puzzles | 1.00 | 0.97 | one member 1.00 (too easy to tell) |

- Against its members' separate answers the team is clearly better, and more samples with voting do not close the
  gap even at the same token count.
- One model allowed to reason did as well as the fast team (0.98 on the audits) with about half the tokens. A team
  pays off when its members cannot do that: fast or small models.
- With the fast members alone, no arm solved the ledgers: nobody can do that arithmetic without tools.
- The 1.0.0 engine returned no usable answer to the audits in 3 of 4 runs. Its three measured runs used
  270,000 to 540,000 tokens each, against about 47,000 now.

Limits: teams of different model families were not tested; the tasks are synthetic; no tools and no
workspace; six tasks per row.

