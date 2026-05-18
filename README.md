# Tuk Tuk PoC

Schedules an on-chain memo to be written 60 seconds from now, without us
submitting the firing tx. A permissionless cranker picks it up.

This is the same mechanic that would back a Pyron time-based rebalancer:
queue a task with a `Timestamp` trigger pointing at our `execute_action`
instruction; the cranker network fires it; our program enforces the rule.

## Important caveats

- **Mainnet only.** Tuk Tuk has no devnet deployment as of last check.
  Costs real SOL.
- **First run costs ~1 SOL refundable deposit** for creating the task
  queue. Closing the queue refunds it.
- Per-task cost: ~10,000 lamports `min_crank_reward` + tx fees. Trivial.

## Run

```bash
cd tuktuk-poc
npm install
npx ts-node poc.ts --wallet <path>
```

Optional flags:

- `--queue <name>` — task queue name (default: `pyron-poc`)
- `--rpc <url>` — RPC URL (default: mainnet-beta)
- `--delay <secs>` — seconds in the future to fire (default: 60)

## What it demonstrates

1. **One-time setup**: create a task queue + register our wallet as a queue authority.
2. **Compile a transaction at queue time**: account list + instruction data
   are serialized into the task PDA on-chain.
3. **Timestamp trigger**: chain natively observes wall-clock time; no external
   attester or webhook needed.
4. **Permissionless execution**: we never submit a tx at fire time. A cranker
   runs it for the crank reward.

## What it does NOT demonstrate

- The rule-validation CPI (would be a real Anchor program in our case)
- The recursive self-rescheduling pattern (would add a `RunTaskReturnV0` from
  the called instruction)
- `RemoteV0` (would be needed if we used a dynamic Jupiter route)
