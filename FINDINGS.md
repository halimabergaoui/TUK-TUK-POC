# Research findings: on-chain Auto-Trades + Tuk Tuk

**Question:** Can we make Auto-Trades mostly on-chain, where the user signs
only strategy creation and on-chain code verifies the rules before
permitting the trade? Can we use Helium's Tuk Tuk for that?

**Answer:** Yes for time-based strategies. Partially for webhook alerts.
Tuk Tuk helps for the first, not the second.

---

## By strategy type


| Strategy | Achievable | Mechanism | Residual trust |
|---|---|---|---|
| **Cron rebalance** (Phoenix/Orca, stable accounts) | ✅ Fully on-chain after user signs | Tuk Tuk Cron + CompiledV0 → on-chain CPI into `execute_action`, PDA-signed | Cranker liveness |
| **Cron rebalance** (Jupiter dynamic route) | 🟡 Rule shape enforced on-chain; backend signs swap body | Tuk Tuk Cron + RemoteV0 → backend ed25519-signs tx body each tick | Backend honesty for route selection |
| **Webhook alerts** (TradingView) | 🟡 Rule shape, counters, and action enforced on-chain | Our Pyron program's `Rule` + `Counter` PDAs + `record_alert` (ed25519 attester sig) + `execute_action` | Alert attester honesty (chain can't see TV) |

---

## What gets built

- **On-chain (new Pyron program)**: `Rule` PDA (user-signed once), `Counter`
  PDAs, `record_alert` instruction, `execute_action` instruction (CPI to
  Guard + trade with PDA signing). This is the real trust upgrade and is
  **needed regardless of Tuk Tuk**.
- **Tuk Tuk**: Adopt **only** for time-based strategies (cron rebalance).
  Skip for webhooks — it doesn't structurally help there.

## What the user signs

Exactly once, at rule creation:

- Rule fields (conditions, action, schedule, attester pubkey, expiry, spending bounds)

Never signs a swap. Never signs at runtime.

---

## Why webhook alerts can't go fully on-chain

Tuk Tuk's only triggers are `Now` and `Timestamp`. The chain has no way to
observe a TradingView webhook. Something off-chain must assert "an alert
fired" — that's the alert attester, and it's the residual trust.

The trust *can* be narrowed by splitting the attester key from the trade
executor key, so the team operating trade execution can't unilaterally
forge alerts. But the chain itself cannot verify that a TV alert really
fired.

Tuk Tuk does not change this — it has no off-chain event listener.

## Why cron rebalance can go fully on-chain

The trigger is wall-clock time, which the chain observes natively via
`Clock::get().unix_timestamp`. After the user signs the rule, no off-chain
party is needed in the trigger path. Tuk Tuk Cron persists the schedule
on-chain and a permissionless cranker network fires it.

If the trade target has stable accounts (Phoenix market, fixed Orca pool),
CompiledV0 stores the call signature on-chain at registration. At run time,
Tuk Tuk's `run_task_v0` invokes our `execute_action` via CPI with
`invoke_signed`, where the signer is a PDA owned by our Pyron program.
No backend signature is in the path.

If the trade requires dynamic route accounts (Jupiter aggregator), we'd
fall back to RemoteV0: a backend server signs fresh tx bytes via ed25519
each tick, and our program verifies the signature before doing the CPI.
The inner swap is still PDA-signed by our program, but the backend gates
which tx body the chain will accept — so the backend is back in the
runtime signing path.

---

## What Tuk Tuk does **not** solve

- Alert authenticity (chain can't observe off-chain events; an attester is needed)
- MEV (no Jito bundles by default; public mempool)
- Dynamic Jupiter routing without re-introducing a backend signature

## What Tuk Tuk **does** solve (for cron)

- On-chain scheduling (no separate scheduler service)
- Permissionless economic execution force (crankers paid in SOL per task)
- Self-rescheduling tasks (a task can return new tasks atomically)

---

## Bottom line

The on-chain Pyron program (Rule + Counter PDAs + `execute_action`) is the
actual trust upgrade. Tuk Tuk is the right tool **only for the
cron-rebalance leg**, and only if we accept stable routing (Phoenix/Orca)
to get fully signature-free execution. For webhook-driven Auto-Trades,
Tuk Tuk adds nothing structural — build the on-chain rule program and
keep BullMQ as the submitter.

---

## PoCs in this directory

- [poc.ts](./poc.ts) — one-shot Memo with `Timestamp` trigger (CompiledV0).
  Demonstrates the basic queue/task/cranker mechanic.
- [cron-poc.ts](./cron-poc.ts) — recurring Memo via Tuk Tuk Cron (CompiledV0).
  This is the shape of a real Pyron cron rebalancer minus the trade CPI.
- [remote-poc.ts](./remote-poc.ts) + [remote-server.ts](./remote-server.ts)
  — RemoteV0: server signs fresh tx bytes each tick. This is the shape of
  a Jupiter-routed cron rebalancer.
