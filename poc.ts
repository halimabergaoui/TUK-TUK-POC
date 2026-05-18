// Tuk Tuk PoC: schedule a Memo to be written on-chain in 60 seconds,
// without us submitting any tx at the trigger time. A permissionless
// cranker picks it up and runs it.
//

// Costs the first run: ~1 SOL refundable deposit + a few thousand lamports
// per task. Subsequent runs against the same queue: just the per-task fee.

import { AnchorProvider, BN, Wallet } from "@coral-xyz/anchor";
import {
  compileTransaction,
  createTaskQueue,
  getTaskQueueForName,
  init,
  queueTask,
  taskQueueAuthorityKey,
} from "@helium/tuktuk-sdk";
import {
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
} from "@solana/web3.js";
import * as fs from "fs";

const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
}

async function main() {
  const walletPath = arg("wallet");
  const queueName = arg("queue", "pyron-poc");
  const rpcUrl = arg("rpc", "https://api.mainnet-beta.solana.com");
  const delaySecs = parseInt(arg("delay", "60"), 10);

  const keypair = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(walletPath, "utf8")))
  );
  const connection = new Connection(rpcUrl, "confirmed");
  const provider = new AnchorProvider(connection, new Wallet(keypair), {
    commitment: "confirmed",
  });
  const program = await init(provider);

  // 1) Ensure we have a task queue. First run pays the 1 SOL refundable deposit.
  let taskQueue = await getTaskQueueForName(program, queueName);
  if (!taskQueue) {
    console.log("creating task queue (1 SOL deposit)...");
    const { pubkeys } = await (
      await createTaskQueue(program, {
        name: queueName,
        minCrankReward: new BN(10_000), // lamports paid to whoever runs each task
        capacity: 10,                    // max in-flight tasks
        lookupTables: [],
        staleTaskAge: 60 * 60 * 48,      // 48h before a missed task is dropped
      })
    ).rpcAndKeys();
    taskQueue = pubkeys.taskQueue!;
  }

  // 2) Ensure our wallet is registered as a queue authority (one-time).
  const authPda = taskQueueAuthorityKey(taskQueue, keypair.publicKey)[0];
  const authAccount = await program.account.taskQueueAuthorityV0.fetchNullable(
    authPda
  );
  if (!authAccount) {
    console.log("registering wallet as queue authority...");
    await program.methods
      .addQueueAuthorityV0()
      .accounts({
        payer: keypair.publicKey,
        queueAuthority: keypair.publicKey,
        taskQueue,
      })
      .rpc();
  }

  // 3) Compile the instruction we want the cranker to run.
  //    Here: write a memo on-chain. In a real Pyron flow this would be a
  //    CompiledV0 calling our `execute_action(rule)` with stable account list.
  const memoIx = new TransactionInstruction({
    keys: [],
    programId: MEMO_PROGRAM_ID,
    data: Buffer.from(`pyron-poc fired at ${new Date().toISOString()}`, "utf8"),
  });
  const { transaction, remainingAccounts } = compileTransaction([memoIx], []);

  // 4) Queue the task with a Timestamp trigger in the future.
  //    The cranker observes Solana clock natively — no external trigger needed.
  const fireAt = Math.floor(Date.now() / 1000) + delaySecs;
  console.log(`queueing task to fire at unix ${fireAt} (~${delaySecs}s)...`);
  const { pubkeys, signature } = await (
    await queueTask(program, {
      taskQueue,
      args: {
        trigger: { timestamp: [new BN(fireAt)] }, // or { now: {} } for ASAP
        crankReward: null,
        freeTasks: 0,
        transaction: { compiledV0: [transaction] },
        description: "pyron-poc-memo",
      },
    })
  )
    .remainingAccounts(remainingAccounts)
    .rpcAndKeys();

  console.log("queue tx:", signature);
  console.log("task pda:", pubkeys.task!.toBase58());

  // 5) Watch for the task account to disappear — closure = it ran.
  console.log("waiting for a cranker to run it...");
  while (true) {
    const acc = await connection.getAccountInfo(pubkeys.task!);
    if (!acc) {
      const sigs = await connection.getSignaturesForAddress(pubkeys.task!, {
        limit: 1,
      });
      console.log("task ran. cranker tx:", sigs[0]?.signature);
      break;
    }
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, 3000));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
