// Tuk Tuk Cron PoC: schedule a Memo to fire every hour, fully on-chain.
//
// Verified against /tmp/tuktuk-investigation/tuktuk/ snapshot:
//   - clockwork_cron 2.0.19 parses 6-field cron (sec min hour dom month dow),
//     year optional. Parsed BPF-side in queue_cron_tasks_v0 / requeue_cron_task_v0.
//   - First tick fires at schedule.next_after(now), evaluated on-chain
//     against Clock::get().unix_timestamp.
//   - The Tuktuk task that queues each cron tick is itself scheduled
//     QUEUE_TASK_DELAY = 300s before the exec timestamp.
//   - Crank reward + per-task rent for each tick is paid out of the
//     cron-job PDA's lamports (queue_cron_tasks_v0 calls cron_job.sub_lamports).
//   - When cron_job balance falls below rent_exempt + crank_reward, the
//     program sets removed_from_queue=true AND next_schedule_task=default.
//     Resuming requires (a) topping up the cron-job PDA, AND (b) calling
//     requeue_cron_task_v0. Top-up alone is not sufficient.
//
// Unverified — do not rely on as truth:
//   - The initial task-queue rent + deposit comes from tuktuk_config.min_deposit,
//     a value I have NOT read from the live mainnet config. Whatever it is,
//     it transfers into the task-queue PDA and is refundable when the queue
//     is closed.
//


import { AnchorProvider, BN, Wallet } from "@coral-xyz/anchor";
import {
  createCronJob,
  cronJobTransactionKey,
  getCronJobForName,
  init as initCron,
} from "@helium/cron-sdk";
import {
  compileTransaction,
  createTaskQueue,
  getTaskQueueForName,
  init,
  taskQueueAuthorityKey,
} from "@helium/tuktuk-sdk";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";

const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);

// clockwork_cron 2.0.19 parser accepts both 6- and 7-field forms (year
// optional, defaults to all years). Verified in
// docs.rs/crate/clockwork-cron/2.0.19/src/parsing.rs:
//   let years = opt(map_res(field, Years::from_field));
//   tuple((seconds, minutes, hours, days_of_month, months, days_of_week, years))
// "0 0 * * * *" => second=0, minute=0, hour=any, dom=any, month=any, dow=any.
// First tick is schedule.next_after(now) — i.e. the next top-of-hour, not
// 60 minutes from init. (See queue_cron_tasks_v0.rs line 106.)
const HOURLY_SCHEDULE = "0 0 * * * *";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
}

async function main() {
  const queueName = arg("queue", "pyron-poc");
  const cronName = arg("cron", "pyron-hourly");
  const rpcUrl = arg("rpc", "https://api.mainnet-beta.solana.com");
  const fundingLamports = parseInt(
    arg("funding", String(0.01 * LAMPORTS_PER_SOL)),
    10
  );

  const rawKey = process.env.SOLANA_KEYPAIR;
  if (!rawKey) throw new Error("SOLANA_KEYPAIR env var not set");
  const keypair = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(rawKey)));
  const connection = new Connection(rpcUrl, "confirmed");
  const provider = new AnchorProvider(connection, new Wallet(keypair), {
    commitment: "confirmed",
  });
  const tuktukProgram = await init(provider);
  const cronProgram = await initCron(provider);

  // 1) Ensure task queue (shared with the one-shot poc.ts).
  let taskQueue = await getTaskQueueForName(tuktukProgram, queueName);
  if (!taskQueue) {
    console.log("creating task queue (transfers tuktuk_config.min_deposit)...");
    const { pubkeys } = await (
      await createTaskQueue(tuktukProgram, {
        name: queueName,
        minCrankReward: new BN(10_000),
        capacity: 10,
        lookupTables: [],
        staleTaskAge: 60 * 60 * 48,
      })
    ).rpcAndKeys();
    taskQueue = pubkeys.taskQueue!;
  }

  // 2) Ensure wallet is registered as a queue authority.
  const authPda = taskQueueAuthorityKey(taskQueue, keypair.publicKey)[0];
  const authAccount =
    await tuktukProgram.account.taskQueueAuthorityV0.fetchNullable(authPda);
  if (!authAccount) {
    console.log("registering wallet as queue authority...");
    await tuktukProgram.methods
      .addQueueAuthorityV0()
      .accounts({
        payer: keypair.publicKey,
        queueAuthority: keypair.publicKey,
        taskQueue,
      })
      .rpc();
  }

  // 3) Cron-job idempotency: if it already exists, we're done.
  let cronJob = await getCronJobForName(cronProgram, cronName);
  if (cronJob) {
    console.log("cron job already exists:", cronJob.toBase58());
    printCloseCommands(rpcUrl, cronName);
    return;
  }

  // 4) Create the cron job. The first Tuktuk task is queued atomically
  //    by the program during initialization.
  console.log(`creating cron job "${cronName}" (${HOURLY_SCHEDULE})...`);
  const { pubkeys: { cronJob: cronJobPubkey } } = await (
    await createCronJob(cronProgram, {
      tuktukProgram,
      taskQueue,
      args: {
        name: cronName,
        schedule: HOURLY_SCHEDULE,
        // The memo doesn't itself schedule more tasks.
        freeTasksPerTransaction: 0,
        // One transaction per cron tick.
        numTasksPerQueueCall: 1,
      },
    })
  ).rpcAndKeys({ skipPreflight: true });
  cronJob = cronJobPubkey;

  // 5) Fund the cron job. queue_cron_tasks_v0 subtracts
  //    (task_queue.min_crank_reward * total_tasks) from this PDA per tick.
  //    The per-task account rent is also paid from this PDA (PdaPayer).
  //    When the balance falls below rent_exempt + crank reward, the program
  //    sets removed_from_queue=true AND next_schedule_task=default. Resuming
  //    then requires both a top-up AND a requeue_cron_task_v0 call —
  //    top-up alone won't restart it.
  console.log(
    `funding cron job with ${fundingLamports / LAMPORTS_PER_SOL} SOL...`
  );
  const fundTx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: keypair.publicKey,
      toPubkey: cronJob,
      lamports: fundingLamports,
    })
  );
  await provider.sendAndConfirm(fundTx);

  // 6) Attach the memo as transaction index 0 on the cron job.
  const memoIx = new TransactionInstruction({
    keys: [],
    programId: MEMO_PROGRAM_ID,
    data: Buffer.from(`pyron-hourly tick at ${new Date().toISOString()}`, "utf8"),
  });
  const { transaction, remainingAccounts } = compileTransaction([memoIx], []);

  console.log("attaching memo as cron transaction index 0...");
  // Per add_cron_transaction_v0.rs, `authority` is a required Signer with
  // a has_one constraint against cron_job.authority — passed explicitly to
  // avoid relying on Anchor auto-resolution.
  await cronProgram.methods
    .addCronTransactionV0({
      index: 0,
      transactionSource: { compiledV0: [transaction] },
    })
    .accounts({
      payer: keypair.publicKey,
      authority: keypair.publicKey,
      cronJob,
      cronJobTransaction: cronJobTransactionKey(cronJob, 0)[0],
    })
    .remainingAccounts(remainingAccounts)
    .rpc({ skipPreflight: true });

  console.log("\ncron job ready:", cronJob.toBase58());
  console.log(`task queue:    ${taskQueue.toBase58()}`);
  console.log(
    `\nMemo will fire every hour on the hour. Watch the task queue for memo txs.`
  );
  printCloseCommands(rpcUrl, cronName);
}

function printCloseCommands(rpcUrl: string, cronName: string) {
  console.log("\nTo stop and reclaim rent (replace <wallet> with your keypair path):");
  console.log(
    `  tuktuk -u ${rpcUrl} -w <wallet> cron-transaction close --cron-name ${cronName} --id 0`
  );
  console.log(
    `  tuktuk -u ${rpcUrl} -w <wallet> cron close --cron-name ${cronName}`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
