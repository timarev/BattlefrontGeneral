# Training data

A fine-tuning set that teaches a small model (default target: **Gemma 4
E2B**) to **use this app's tool correctly**. It does not teach the model to
play the game better.

## Why this set exists

In a match the model never calls the game server itself. The harness shows
it the board and a numbered list of **LEGAL ACTIONS**, and the model answers
with one tool call:

```json
play_action({"action": 3, "fields": {"toSpaceId": "n2"}, "why": "Moves the Armor at m2 to n2."})
```

The harness turns that into a game command, sends it over MCP, and replies
with the result and the **next** list. A turn takes many such calls: play a
card, order units, move each one, battle, end the turn.

Small models get the call wrong in a few ways, and each mistake costs a
retry. After ten failures in a row (the default setting) the autopilot takes
over the move:

| Mistake | What goes wrong |
| --- | --- |
| Stale number | After each step the list is renumbered. The model sends the number an action had in the *previous* list, which now means something else or doesn't exist. |
| Missing field | The action has a `fields:` line (`toSpaceId = one of [...]`), and the model leaves the value out. |
| Commissar card | On the Eastern Front, every Red Army card play also needs `commitCardId`, the card kept under the Commissar chip. Models forget it. |
| Wrong value | A field value that isn't in the action's list. |
| No call | A plan or a sentence with no `play_action` call, so nothing is played. |

Every example in this set is the **right call** for one of these moments.

## Where the examples come from

None of it comes from earlier matches. `npm run training-data` creates two
throwaway players on the real game server and plays fresh games between
them through the game's MCP, exactly as the harness does. A scripted player
picks **random legal actions**, so the moves are unremarkable on purpose:
the model learns the call, not the tactics. Half of the games are on the
Eastern Front so the Commissar card comes up often.

For every step, the script records the board and the list the model would
have seen, then builds the conversation with the harness's own code
(`src/prompts.ts`, `src/board.ts`, `src/legal.ts`). The prompts in the set
are therefore the same text a model gets in a real match: the system prompt
with the rules, the diary of earlier turns, the full board at the start of
the turn, and the short result after each step.

## What one turn turns into

Take one Allies move-step in *Gates of Moscow*. The conversation so far:

```
system     You are Vlad, an AI general commanding the Allies ... (rules, how to call play_action)
user       YOUR TURN 4. ... the board ... LEGAL ACTIONS: 1. Play Attack · Center ...
assistant  [plan] + play_action({"action": 1, "fields": {"commitCardId": "DirectFromHQ-2"}, ...})
tool       Accepted: PlayCard. ... next list ...
assistant  play_action({"action": 1, "fields": {"toSpaceId": "m4"}, ...})
tool       Accepted: MoveUnit. Events: Artillery l4 → m4 ... It is still your move.
           LEGAL ACTIONS:
           1. Move Infantry at l5      fields: toSpaceId = one of [l6, k5, l4, ...]
           2. Move Infantry at m5      fields: toSpaceId = one of [m6, l6, n4, ...]
           3. Move Armor at m2         fields: toSpaceId = one of [m3, l3, l2, ..., n2, ...]
           ...
           6. Done moving: continue to the Battle step
```

The example's answer is the next call, using number 3 from **this** list
and a value from its own field list:

```json
{"action": 3, "fields": {"toSpaceId": "n2"}, "why": "Moves the Armor at m2 to n2."}
```

Each step of a turn can become an example like this. The first step of every
turn is always kept (it carries the plan), every Commissar card play is
kept, and about 30% of the other steps are sampled so that long turns don't
dominate.

## The kinds of examples

**Plain calls** (`kind: "play"`): the right call for the current list.

- At the first step of a turn, the reply has a 2-3 sentence plan **and** the
  call, as the system prompt asks. After that, the reply is the call only.
- Every field the action asks for is filled in with a value from its list.
  An action without a `fields:` line gets no `fields`.
- Many of these come right after the list was renumbered (tag
  `renumbered`), which is where stale numbers happen.

**Recovery** (`kind: "recovery"`): the prompt ends with a typical mistake
and the harness's real answer to it. The answer the model learns is the fix.
For example, a stale number:

```
assistant  play_action({"action": 3, "why": "Orders p2u15, one of the units in my plan."})
tool       Not sent: There is no legal action number 3. Choose a number from 1 to 2.

           The current LEGAL ACTIONS:
           1. Order a unit
              fields: unitId = one of [p2u13, p2u14, p2u15, ...]
           2. Done ordering: continue to the Move step

           Pick a number from THIS list. For example, action 1 is sent as: {"action":1,"fields":{"unitId":"p2u13"}}
```

and the answer:

```json
{"action": 1, "fields": {"unitId": "p2u15"}, "why": "Orders p2u15, one of the units in my plan."}
```

The mistakes covered are a stale number, a wrong value, a plan with no call
("Plan noted. Now call play_action...") and words with no call ("You did not
choose an action...").
Only mistakes the harness really refuses are used: if the harness would
have quietly corrected the call, no recovery example is made. That is why a
missing field, `commitCardId` included, has none: the harness fills in its
first allowed value. Plain calls still teach the model to send them.

## Reading a line

One line per example, in TRL's conversational **prompt/completion** format.
The trainer only scores the `completion`, so the model learns the answer
and not the board or the harness's replies.

```json
{
  "prompt":     [ {"role": "system", ...}, {"role": "user", ...}, {"role": "assistant", "tool_calls": [...]}, {"role": "tool", ...} ],
  "completion": [ {"role": "assistant", "content": "", "tool_calls": [{"type": "function", "function": {"name": "play_action", "arguments": {"action": 3, "fields": {"toSpaceId": "n2"}, "why": "..."}}}]} ],
  "tools":      [ play_action, read_history ],
  "meta":       {"scenario": "Gates of Moscow", "side": "Allies", "turnNo": 4, "step": 2, "kind": "play", "tags": ["needs_fields", "renumbered"]}
}
```

- `tools` holds the same two tool definitions the harness sends.
- `arguments` is an object, as Hugging Face chat templates expect.
- `meta` describes the example and is dropped before training:

| `meta` field | Meaning |
| --- | --- |
| `kind` | `play` (a plain call) or `recovery` (a fix after a mistake) |
| `step` | Which call of the turn this is (0 = the first, with the plan) |
| `tags` | `needs_fields` / `no_fields`, `commissar`, `renumbered`, and for recovery the mistake: `fix_stale_number`, `fix_wrong_value`, `fix_plan_without_call`, `fix_no_call` |

## Files and counts

| File | |
| --- | --- |
| `train.jsonl` | 1,731 examples from 10 games |
| `valid.jsonl` | 251 examples from 2 other games, so no position is in both files |
| `stats.json` | The counts of the last build |

| Build of 2026-12-27 (seed 1) | |
| --- | --- |
| Games | 12, about 40 turns each, 7 on the Eastern Front (5 with the Red Army's Commissar) |
| Plain calls | 1,410 |
| Recovery | 572: 179 stale number, 97 wrong value, 94 plan without a call, 202 words without a call |
| All examples | 1,072 with fields, 910 without, 876 right after a renumbering, 99 with `commitCardId` |
| Size | about 14.6 M tokens; a typical prompt is 24k characters (about 6k tokens), the longest 51k |

The `.jsonl` files are about 55 MB and rebuilt with one command, so they are
not committed (see `.gitignore`).

## What it does not teach

- **Strategy.** The moves are random legal ones and the plans just describe
  them. Train for one epoch, so the model picks up the format without
  copying the random play.
- **The JSON tool mode.** Every example uses native tool calls, which is how
  Gemma is set up in the app.

## Rebuild

Start the game's development stack in the Battlefront repo. Its database
is in memory, so the throwaway players and games are gone when it stops:

```bash
MP_ADMIN_TOKEN=change-me docker compose up -d db api multiplayer
```

Then, in this repo:

```bash
npm install
npm run training-data
```

The same seed gives the same choices. Rebuild after changing the prompts,
the board text or the game's rules, so the examples match the current code.

| Option | Default | |
| --- | --- | --- |
| `--games <n>` | `12` | Games to play |
| `--max-turns <n>` | `20` | Turns per side before a game is cut off |
| `--scenarios <regex>` | all enabled | e.g. `--scenarios eastern` |
| `--keep <share>` | `0.3` | Share of later steps kept (first steps and Commissar cards always) |
| `--recovery <share>` | `0.15` | Steps that also get a recovery example (0.5 for Commissar cards) |
| `--valid <share>` | `0.1` | Share of games for validation |
| `--max-prompt-chars <n>` | `56000` | Drop longer prompts (about 16k tokens) |
| `--seed <n>` | `1` | The scripted player's choices |
| `--game <url>` | `GAME_MCP_URL` or `http://localhost:5200` | The game's multiplayer server |
| `--admin-token <token>` | `GAME_ADMIN_TOKEN` or `change-me` | Its admin token |

## Training Gemma 4 E2B

With [Unsloth](https://github.com/unslothai/unsloth) and TRL (LoRA, one GPU
with 16-24 GB is enough at 16k context). Check the exact model id on Hugging
Face; the harness serves `unsloth/gemma-4-E2B-it-GGUF`.

```python
from unsloth import FastLanguageModel
from datasets import load_dataset
from trl import SFTConfig, SFTTrainer

model, tokenizer = FastLanguageModel.from_pretrained(
    "unsloth/gemma-4-E2B-it", max_seq_length=16384, load_in_4bit=True)
model = FastLanguageModel.get_peft_model(
    model, r=16, lora_alpha=16, lora_dropout=0,
    target_modules=["q_proj", "k_proj", "v_proj", "o_proj",
                    "gate_proj", "up_proj", "down_proj"],
    use_gradient_checkpointing="unsloth")

data = load_dataset("json", data_files={
    "train": "training data/train.jsonl",
    "validation": "training data/valid.jsonl"}).remove_columns("meta")

trainer = SFTTrainer(
    model=model, processing_class=tokenizer,
    train_dataset=data["train"], eval_dataset=data["validation"],
    args=SFTConfig(
        max_length=16384, completion_only_loss=True,
        per_device_train_batch_size=1, gradient_accumulation_steps=8,
        num_train_epochs=1, learning_rate=1e-4, warmup_ratio=0.05,
        lr_scheduler_type="cosine", logging_steps=10,
        eval_strategy="steps", eval_steps=50, output_dir="gemma-general"))
trainer.train()

# Back into the harness: a GGUF for the same model server
model.save_pretrained_gguf("gemma-general-gguf", tokenizer, quantization_method="q4_k_m")
```

Before training, render one example with
`tokenizer.apply_chat_template(row["prompt"] + row["completion"], tools=row["tools"], tokenize=False)`
and check the call comes out in Gemma's native tool-call syntax.

To see whether it worked, serve the GGUF on the same provider, point a
player at it, and compare its refused commands and autopilot takeovers on
the dashboard with the base model's.
