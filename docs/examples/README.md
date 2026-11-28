# FerryCat Payload Examples

Copy-paste templates for both read-only review contracts (Track A, ADR-0004) and zero-write patch
proposal contracts (Track B `write_mode: "proposal"`, ADR-0007). Test 21D validates every JSON
payload against the real Zod / Ajv / unified-diff validators and executes both `.cjs` handlers
end-to-end in strict `envelope` mode, so they cannot silently drift from the engine.

| File | Track | Used by | What it shows |
| :--- | :--- | :--- | :--- |
| [`dispatch.example.json`](dispatch.example.json) | Track A (`code_review`) | `ferrycat-cli dispatch` / MCP `dispatch_contract` | pointers with and without `line_range`, a Draft-07 `contract_schema`, explicit `exec_ttl_sec` |
| [`fulfill.example.json`](fulfill.example.json) | Track A (`code_review`) | `ferrycat-cli fulfill` / MCP `fulfill_contract` | `result_summary` + `structured_output` matching the schema above, advisory `fixes` |
| [`handler.example.cjs`](handler.example.cjs) | Track A (`code_review`) | `worker --exec-file` / daemon `exec_file` | reading the contract from stdin, logging freely, emitting `structured_output` in `ferrycat_delivery` |
| [`dispatch-proposal.example.json`](dispatch-proposal.example.json) | Track B (`proposal`) | `ferrycat-cli dispatch` / MCP `dispatch_contract` | `task_type: "implementation"` with `write_mode: "proposal"` for conflict-free shared workspaces |
| [`fulfill-proposal.example.json`](fulfill-proposal.example.json) | Track B (`proposal`) | `ferrycat-cli fulfill` / MCP `fulfill_contract` | `result_summary` + unified git diff in `proposed_patch` while leaving disk untouched |
| [`proposal-handler.example.cjs`](proposal-handler.example.cjs) | Track B (`proposal`) | `worker --exec-file` / daemon `exec_file` | generating a unified diff without mutating disk and emitting `proposed_patch` in `ferrycat_delivery` |

## 1. Dispatch (Review or Proposal)

Replace `workspace_root` with the absolute path of the repository both hosts can see, then:

```bash
# Track A: read-only code review
ferrycat-cli dispatch --file docs/examples/dispatch.example.json

# Track B: zero-write patch proposal (ADR-0007)
ferrycat-cli dispatch --file docs/examples/dispatch-proposal.example.json
```

`pointers[].path` is relative to `workspace_root` and must exist; every file is hashed (full-file
SHA-256) at dispatch time. `line_range` is a focus hint for the worker, not a hashing boundary.

## 2. Fulfill & Atomic Proposal Apply (Manual / MCP)

Use the `contract_id` and `claim_token` returned by `poll`:

```bash
# Track A: submit structured review output
ferrycat-cli fulfill --id <contract_id> --token <claim_token> --file docs/examples/fulfill.example.json

# Track B: submit zero-write proposed_patch, dry-run verify baseline lock, then apply atomically
ferrycat-cli fulfill --id <contract_id> --token <claim_token> --file docs/examples/fulfill-proposal.example.json
ferrycat-cli apply --id <contract_id> --dry-run
ferrycat-cli apply --id <contract_id> --agent antigravity
```

Explicit `--id` / `--token` / `--agent` / `--proposed-patch-file` flags override values in the file.
In `proposal` mode, `apply` verifies that every touched pointer file on disk still matches the
dispatch SHA-256 baseline before running `git apply` (returning `PROPOSAL_CONFLICT` with zero writes
if any file drifted mid-flight).

## 3. Automated handlers (`--exec-file`, daemon)

The supervisor pipes the claimed contract to the child as a single JSON object on **stdin** and
injects `FERRYCAT_CONTRACT_ID`, `FERRYCAT_TASK_TYPE`, `FERRYCAT_WORKSPACE_ROOT`,
`FERRYCAT_TARGET_AGENT` and `FERRYCAT_CLAIM_TOKEN`. Other host env vars are dropped unless named
with `--pass-env` (or `pass_env` in `ferrycat.config.json`).

### stdout delivery contract (REQ-ENG-04 & ADR-0007)

How stdout becomes the deliverable is fixed, never guessed:

| stdout shape | `--delivery auto` (default) | `--delivery envelope` |
| :--- | :--- | :--- |
| One line `{"ferrycat_delivery":{...}}`, other lines are logs | accepted (`ENVELOPE`) | accepted |
| Whole stdout is one JSON object with `result_summary`, `structured_output`, and/or `proposed_patch` | accepted, only recognized keys (`LEGACY_KEYS`) | rejected: `DELIVERY_MISSING` |
| Any other JSON object, e.g. a trailing log line | plain-text `result_summary` only, with a warning (`RAW_TEXT`) | rejected: `DELIVERY_MISSING` |
| Plain text | `result_summary` (`RAW_TEXT`) | rejected: `DELIVERY_MISSING` |
| Two or more envelope lines | rejected: `DELIVERY_AMBIGUOUS` | rejected |
| Envelope with unknown keys / wrong types / empty | rejected: `DELIVERY_MALFORMED` | rejected |

Envelope keys: `result_summary` (non-empty string), `structured_output` (object),
`proposed_patch` (non-empty unified diff string for `write_mode: "proposal"`), and
`artifacts_pointers` (array of `{ path, description }`). At least one of `result_summary`,
`structured_output`, or `proposed_patch` is required.

```bash
# Run review handler
ferrycat-cli worker --agent workbuddy --mode=exec --once \
  --exec-file docs/examples/handler.example.cjs --delivery envelope

# Run zero-write proposal handler
ferrycat-cli worker --agent workbuddy --mode=exec --once \
  --exec-file docs/examples/proposal-handler.example.cjs --delivery envelope
```

Daemon equivalent in `ferrycat.config.json`:

```json
{
  "agents": {
    "workbuddy": {
      "handlers": {
        "code_review": { "exec_file": "./docs/examples/handler.example.cjs", "delivery": "envelope" },
        "implementation": { "exec_file": "./docs/examples/proposal-handler.example.cjs", "delivery": "envelope" }
      }
    }
  }
}
```

Exit codes: `0` submits the delivery through `fulfill` (TOCTOU fingerprint re-check, `proposed_patch`
validation, and schema validation still apply); non-zero marks the contract `FAILED` with stderr as
the reason.
