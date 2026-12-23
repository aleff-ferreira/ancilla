# Emergence evaluation

Does the Orchestrator answer better than its members' separate analyses pooled together? Every arm runs on
the same generated tasks, each scored by code against exact ground truth.

| Arm | What runs |
|---|---|
| `single` | One member answers alone. |
| `lead` | The Lead model answers alone: the control when the Lead is stronger than the members. |
| `pooled` | The three members answer alone; answers are combined by per-item majority. This is the "sum of the parts". |
| `engine` | Ancilla's Orchestrator runs the team (`--engine name=path/to/packages/daemon/dist`, repeatable to compare builds). |

`--team` picks the preset in `arms.mjs`: `weak` (three fast members and a fast Lead), `mixed` (the same members,
a reasoning Lead) or `expert` (two weak members, one strong one, a weak Lead).

Tasks (`tasks.mjs`), each seeded so that fresh seeds are a held-out set:

- **audit**: find every non-compliant service under dated, amended rules, including a transitive dependency rule
  and a cap decided over the whole inventory. Scored by F1.
- **puzzle**: a logic puzzle with exactly one solution. Scored by cells.
- **ledger**: exact per-department totals over 70 lines with exclusion rules. Scored by departments exact.

Run from the repository root after `npm run build --workspace @ancilla/daemon`:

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

## What it showed (23 December 2026, engine 1.1.0, seeds 101-106)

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

