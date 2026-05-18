// Registers a cron job that fires every minute via RemoteV0:
// the cranker fetches fresh instruction bytes from our server at each tick.
//
// One-time setup. After this runs, the cron lives on-chain indefinitely
// until the cron-job PDA's SOL runs out.
//
//
// Verified shapes:
//   - TransactionSourceV0::RemoteV0 { url, signer } at
//     programs/tuktuk/src/state.rs:251.
//   - addCronTransactionV0 stores TransactionSourceV0 untouched for non-
//     Compiled variants (programs/cron/src/instructions/add_cron_transaction_v0.rs:38-44).
//
// Not verified: that the public Helium crank-turner network will reach
// arbitrary HTTP(S) URLs in practice. The protocol allows it; operational
// reality may depend on cranker config.

import { AnchorProvider, BN, Wallet } from "@coral-xyz/anchor";
import {
  createCronJob,
  cronJobTransactionKey,
  getCronJobForName,
  init as initCron,
} from "@helium/cron-sdk";
import {
  createTaskQueue,
  customSignerKey,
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
} from "@solana/web3.js";

// Must match remote-server.ts.
const PDA_SEEDS = [Buffer.from("pyron-remote-poc")];

// Every minute for demo visibility. "0 0 * * * *" for hourly.
const SCHEDULE = "0 * * * * *";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
}

async function main() {
  const queueName = arg("queue", "pyron-poc");
  const cronName = arg("cron", "pyron-remote");
  const rpcUrl = arg("rpc", "https://api.mainnet-beta.solana.com");
  const serverUrl = arg("url"); // e.g. https://abc.ngrok.io/transfer
  const cronFunding = parseInt(
    arg("funding", String(0.01 * LAMPORTS_PER_SOL)),
    10
  );
  const pdaFunding = parseInt(
    arg("pda-funding", String(0.005 * LAMPORTS_PER_SOL)),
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

  // 1) Task queue.
  let taskQueue = await getTaskQueueForName(tuktukProgram, queueName);
  if (!taskQueue) {
    console.log("creating task queue...");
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

  // 2) Queue authority.
  const authPda = taskQueueAuthorityKey(taskQueue, keypair.publicKey)[0];
  const authAccount =
    await tuktukProgram.account.taskQueueAuthorityV0.fetchNullable(authPda);
  if (!authAccount) {
    console.log("registering queue authority...");
    await tuktukProgram.methods
      .addQueueAuthorityV0()
      .accounts({
        payer: keypair.publicKey,
        queueAuthority: keypair.publicKey,
        taskQueue,
      })
      .rpc();
  }

  // 3) Pre-fund the customSigner PDA. It's the "from" of every transfer the
  //    server constructs; each tick drains a random ~100..10000 lamports.
  const [pdaWallet] = customSignerKey(taskQueue, PDA_SEEDS);
  console.log(
    `funding customSigner PDA ${pdaWallet.toBase58()} ` +
      `with ${pdaFunding / LAMPORTS_PER_SOL} SOL...`
  );
  await provider.sendAndConfirm(
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: keypair.publicKey,
        toPubkey: pdaWallet,
        lamports: pdaFunding,
      })
    )
  );

  // 4) Cron job (idempotent by name).
  let cronJob = await getCronJobForName(cronProgram, cronName);
  if (cronJob) {
    console.log("cron job already exists:", cronJob.toBase58());
    return;
  }

  console.log(`creating cron "${cronName}" with schedule "${SCHEDULE}"...`);
  const {
    pubkeys: { cronJob: cronJobPubkey },
  } = await (
    await createCronJob(cronProgram, {
      tuktukProgram,
      taskQueue,
      args: {
        name: cronName,
        schedule: SCHEDULE,
        freeTasksPerTransaction: 0,
        numTasksPerQueueCall: 1,
      },
    })
  ).rpcAndKeys({ skipPreflight: true });
  cronJob = cronJobPubkey;

  console.log(
    `funding cron-job PDA with ${cronFunding / LAMPORTS_PER_SOL} SOL ` +
      `(pays crank reward + per-tick rent)...`
  );
  await provider.sendAndConfirm(
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: keypair.publicKey,
        toPubkey: cronJob,
        lamports: cronFunding,
      })
    )
  );

  // 5) Register the RemoteV0 source. Struct-enum-variant Anchor encoding:
  //    { remoteV0: { url, signer } }.
  console.log(`registering RemoteV0 source ${serverUrl}...`);
  await cronProgram.methods
    .addCronTransactionV0({
      index: 0,
      transactionSource: {
        remoteV0: { url: serverUrl, signer: keypair.publicKey },
      },
    })
    .accounts({
      payer: keypair.publicKey,
      authority: keypair.publicKey,
      cronJob,
      cronJobTransaction: cronJobTransactionKey(cronJob, 0)[0],
    })
    .rpc({ skipPreflight: true });

  console.log("\ndone.");
  console.log(`  cron job:            ${cronJob.toBase58()}`);
  console.log(`  task queue:          ${taskQueue.toBase58()}`);
  console.log(`  signer (= server):   ${keypair.publicKey.toBase58()}`);
  console.log(`  transfer source PDA: ${pdaWallet.toBase58()}`);
  console.log(`  server url:          ${serverUrl}`);
  console.log("\nThe cranker will POST to your server every minute. Each call");
  console.log("returns a fresh transfer ix with a random lamport amount.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
