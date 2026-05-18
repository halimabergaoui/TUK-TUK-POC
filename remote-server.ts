// Remote signing server for Tuktuk RemoteV0 tasks.
//
// Each time the cranker is about to fire a task, it POSTs to /transfer.
// We compute a SystemProgram.transfer with a RANDOM amount, sign the
// serialized RemoteTaskTransactionV0 with ed25519, and return:
//   { transaction: base64, signature: base64, remaining_accounts: [...] }
//
// The "from" account is a customSigner PDA derived from (taskQueue, seeds).
// Tuktuk signs for that PDA at run-task time using the seeds we embed in
// the compiled tx. To make this demo actually move SOL, you must pre-fund
// the customSigner PDA — remote-poc.ts does that during registration.
//
// Protocol verified against:
//   /tmp/tuktuk-investigation/tuktuk/solana-programs/packages/remote-example-server/src/index.ts
//   /tmp/tuktuk-investigation/tuktuk/solana-programs/packages/tuktuk-sdk/src/transaction.ts
//
//
// Then expose the port (e.g. ngrok http 3000) and pass the public URL
// to remote-poc.ts as --url <https://abc.ngrok.io/transfer>.

import { AnchorProvider, BN, Wallet } from "@coral-xyz/anchor";
import {
  compileTransaction,
  customSignerKey,
  init,
  RemoteTaskTransactionV0,
} from "@helium/tuktuk-sdk";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import express from "express";
import nacl from "tweetnacl";

// Same seeds remote-poc.ts uses when pre-funding the PDA.
// Change both together if you change one.
const PDA_SEEDS = [Buffer.from("pyron-remote-poc")];

async function main() {
  const rpcUrl = process.env.SOLANA_RPC ?? "https://api.mainnet-beta.solana.com";
  const rawKey = process.env.SOLANA_KEYPAIR;
  if (!rawKey) throw new Error("SOLANA_KEYPAIR env var not set");
  const signerKeypair = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(rawKey))
  );

  // We init the Tuktuk program only to get its accounts coder for
  // serializing RemoteTaskTransactionV0. No on-chain writes from this server.
  const connection = new Connection(rpcUrl, "confirmed");
  const provider = new AnchorProvider(connection, new Wallet(signerKeypair), {
    commitment: "confirmed",
  });
  const program = await init(provider);
  const coder = program.coder.accounts;

  const app = express();
  app.use(express.json());

  app.get("/health", (_req, res) => res.json({ ok: true }));

  app.post("/transfer", async (req, res) => {
    try {
      const taskPk = new PublicKey(req.body.task);
      const taskQueuePk = new PublicKey(req.body.task_queue);
      const taskQueuedAt = new BN(req.body.task_queued_at);

      // Different amount every fire — this is what proves the bytes
      // are computed fresh, not replayed.
      const lamports = 100 + Math.floor(Math.random() * 9_900); // 100..10_000

      // PDA controlled by Tuktuk (signs via seeds at run-task time).
      const [pdaWallet, bump] = customSignerKey(taskQueuePk, PDA_SEEDS);
      const bumpBuf = Buffer.alloc(1);
      bumpBuf.writeUInt8(bump);

      const ix = SystemProgram.transfer({
        fromPubkey: pdaWallet,
        toPubkey: signerKeypair.publicKey,
        lamports,
      });

      // signerSeeds shape: [...seeds, bumpByte] per signer, wrapped in [...]
      const { transaction, remainingAccounts } = compileTransaction(
        [ix],
        [[...PDA_SEEDS, bumpBuf]]
      );

      // verificationHash is computed over { task, queuedAt, accounts[] }.
      // The SDK's constructor expects fields.transaction.accounts to be the
      // PublicKey[] from remainingAccounts — it then clears the field for
      // serialization. (See tuktuk-sdk/src/transaction.ts:47-76.)
      const remoteTx = new RemoteTaskTransactionV0({
        task: taskPk,
        taskQueuedAt,
        transaction: {
          ...transaction,
          accounts: remainingAccounts.map((a) => a.pubkey),
        },
      });

      const serialized = await RemoteTaskTransactionV0.serialize(
        coder,
        remoteTx
      );
      const signature = nacl.sign.detached(
        Uint8Array.from(serialized),
        signerKeypair.secretKey
      );

      console.log(
        `[${new Date().toISOString()}] /transfer ${lamports} lamports ` +
          `from ${pdaWallet.toBase58()} → ${signerKeypair.publicKey.toBase58()} ` +
          `(task ${taskPk.toBase58()})`
      );

      res.json({
        transaction: serialized.toString("base64"),
        signature: Buffer.from(signature).toString("base64"),
        remaining_accounts: remainingAccounts.map((a) => ({
          pubkey: a.pubkey.toBase58(),
          is_writable: a.isWritable,
          is_signer: a.isSigner,
        })),
      });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: String(e) });
    }
  });

  const port = parseInt(process.env.PORT ?? "3000", 10);
  app.listen(port, () => {
    console.log(`remote server listening on :${port}`);
    console.log(`signer pubkey: ${signerKeypair.publicKey.toBase58()}`);
    console.log(`expose publicly (e.g. ngrok http ${port}) so the cranker can reach it.`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
