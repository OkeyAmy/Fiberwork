import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  FiberRpcClient,
  type HexString,
  type Script,
  buildXudtTypeScript,
  ccc,
  encodeScriptMoleculeHex,
  encodeU128Hex,
  encodeU64Hex,
  resolveDevnetScriptsFromRpc,
  scriptsEqual,
} from "../../packages/fiber-client/src/index.js";

const CKB_RPC_URL = process.env.CKB_RPC_URL ?? "http://127.0.0.1:8114";
const HUB_RPC_URL = process.env.FIBER_RPC_URL ?? "http://127.0.0.1:8227";
const PAYER_RPC_URL = process.env.FIBER_PAYER_RPC_URL ?? "http://127.0.0.1:8237";

// Upstream genesis issued key from nervosnetwork/fiber tests/nodes/deployer/dev.toml (20B CKB)
const GENESIS_MINER_KEY: HexString =
  "0xd00c06bfd800d27397002dca6fb0993d5ba6399b4238b2f29ee9deb97593d2bc";

// Deterministic devnet treasury key for real CKB/xUDT L1 payouts
const DEVNET_TREASURY_KEY: HexString = (
  process.env.CKB_PAYOUT_PRIVATE_KEY?.trim() ||
  `0x${createHash("sha256").update("fiberpay-devnet-treasury-payout-ckb").digest("hex")}`
) as HexString;

const SHANNONS_PER_CKB = 100_000_000n;
const RUSD_UNIT = 100_000_000n;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function ckbRpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(CKB_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const payload = (await res.json()) as { result?: T; error?: { code: number; message: string } };
  if (payload.error) {
    throw new Error(`CKB RPC ${method} error (${payload.error.code}): ${payload.error.message}`);
  }
  return payload.result as T;
}

async function mineBlocks(count: number): Promise<string> {
  let lastHash = "";
  for (let i = 0; i < count; i += 1) {
    lastHash = await ckbRpc<string>("generate_block", []);
    await sleep(80);
  }
  const tipHex = await ckbRpc<string>("get_tip_block_number", []);
  const tipNum = BigInt(tipHex);
  for (let i = 0; i < 40; i += 1) {
    const idx = await ckbRpc<{ block_number: string } | null>("get_indexer_tip", []);
    if (idx && BigInt(idx.block_number) >= tipNum) {
      break;
    }
    await sleep(100);
  }
  return lastHash;
}

async function waitTxCommitted(txHash: string): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await mineBlocks(1);
    const txRes = await ckbRpc<{ tx_status: { status: string } } | null>("get_transaction", [
      txHash,
    ]);
    if (txRes?.tx_status.status === "committed") {
      await mineBlocks(2);
      return;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for tx ${txHash} to commit`);
}

async function getWalletCkbBalance(client: ccc.Client, lock: Script): Promise<bigint> {
  let total = 0n;
  for await (const cell of client.findCellsByLock(
    { codeHash: lock.code_hash, hashType: lock.hash_type, args: lock.args },
    undefined,
    true,
  )) {
    if (!cell.cellOutput.type && cell.outputData === "0x") {
      total += cell.cellOutput.capacity;
    }
  }
  return total;
}

async function getWalletUdtBalance(
  client: ccc.Client,
  lock: Script,
  typeScript: Script,
): Promise<bigint> {
  let total = 0n;
  for await (const cell of client.findCellsByLock(
    { codeHash: lock.code_hash, hashType: lock.hash_type, args: lock.args },
    { codeHash: typeScript.code_hash, hashType: typeScript.hash_type, args: typeScript.args },
    true,
  )) {
    total += ccc.udtBalanceFrom(cell.outputData);
  }
  return total;
}

function isChannelReadyState(stateName: string): boolean {
  return stateName === "ChannelReady" || stateName === "CHANNEL_READY";
}

async function openAndWaitChannel(
  payerClient: FiberRpcClient,
  hubClient: FiberRpcClient,
  hubPubkey: string,
  fundingAmount: bigint,
  udtTypeScript: Script | undefined,
  label: string,
): Promise<{ channelId: HexString; channelOutpoint: HexString; localBalance: string; remoteBalance: string }> {
  const existingPayer = await payerClient.listChannels({});
  const existingReady = existingPayer.channels.find(
    (c) =>
      isChannelReadyState(c.state.state_name) &&
      scriptsEqual(c.funding_udt_type_script, udtTypeScript ?? null),
  );
  if (existingReady) {
    console.log(`[devnet] ${label} channel already ChannelReady: ${existingReady.channel_id}`);
    return {
      channelId: existingReady.channel_id,
      channelOutpoint: existingReady.channel_outpoint,
      localBalance: BigInt(existingReady.local_balance).toString(),
      remoteBalance: BigInt(existingReady.remote_balance).toString(),
    };
  }

  const openRes = await payerClient.openChannel({
    pubkey: hubPubkey,
    funding_amount: encodeU128Hex(fundingAmount),
    public: true,
    ...(udtTypeScript ? { funding_udt_type_script: udtTypeScript } : {}),
  });
  console.log(`[devnet] Opened ${label} channel temp_id=${openRes.temporary_channel_id}`);

  for (let i = 0; i < 90; i += 1) {
    await mineBlocks(1);
    await sleep(350);
    const [payerList, hubList] = await Promise.all([
      payerClient.listChannels({}),
      hubClient.listChannels({}),
    ]);
    const pChan = payerList.channels.find(
      (c) =>
        isChannelReadyState(c.state.state_name) &&
        scriptsEqual(c.funding_udt_type_script, udtTypeScript ?? null),
    );
    const hChan = pChan
      ? hubList.channels.find(
          (c) => c.channel_id === pChan.channel_id && isChannelReadyState(c.state.state_name),
        )
      : undefined;
    if (pChan && hChan) {
      console.log(
        `[devnet] ${label} channel READY: id=${pChan.channel_id} outpoint=${pChan.channel_outpoint}`,
      );
      return {
        channelId: pChan.channel_id,
        channelOutpoint: pChan.channel_outpoint,
        localBalance: BigInt(pChan.local_balance).toString(),
        remoteBalance: BigInt(pChan.remote_balance).toString(),
      };
    }
  }
  throw new Error(`Timed out waiting for ${label} channel to become ChannelReady`);
}

function resolveContainerIp(serviceName: string): string | null {
  try {
    const out = execFileSync(
      "docker",
      [
        "inspect",
        serviceName,
        "--format",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      ],
      { encoding: "utf8" },
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

function upsertEnvFile(updates: Record<string, string>): void {
  const root = process.cwd();
  const envPath = resolve(root, ".env");
  const examplePath = resolve(root, ".env.example");
  let content = "";
  if (existsSync(envPath)) {
    content = readFileSync(envPath, "utf8");
  } else if (existsSync(examplePath)) {
    content = readFileSync(examplePath, "utf8");
  }
  const lines = content.split(/\r?\n/).filter((l, idx, arr) => !(idx === arr.length - 1 && l === ""));
  const map = new Map<string, number>();
  lines.forEach((line, idx) => {
    const m = line.match(/^([A-Z0-9_]+)=/);
    if (m) map.set(m[1], idx);
  });
  for (const [k, v] of Object.entries(updates)) {
    const entry = `${k}=${v}`;
    const existingIdx = map.get(k);
    if (existingIdx !== undefined) {
      lines[existingIdx] = entry;
    } else {
      lines.push(entry);
    }
  }
  writeFileSync(envPath, `${lines.join("\n")}\n`, "utf8");
}

function upsertPostgresRusdAsset(
  rusdScript: Script,
  rusdMoleculeHex: HexString,
  cellDeps: unknown[],
): void {
  const scriptJson = JSON.stringify(rusdScript);
  const cellDepsJson = JSON.stringify(cellDeps);
  const sql = `
INSERT INTO assets_whitelist (symbol, name, decimals, type_script, type_script_molecule_hex, cell_deps, enabled)
VALUES (
  'RUSD',
  'Stable++ RUSD (Devnet)',
  8,
  '${scriptJson.replace(/'/g, "''")}'::jsonb,
  '${rusdMoleculeHex}',
  '${cellDepsJson.replace(/'/g, "''")}'::jsonb,
  TRUE
)
ON CONFLICT (symbol) DO UPDATE SET
  name = EXCLUDED.name,
  type_script = EXCLUDED.type_script,
  type_script_molecule_hex = EXCLUDED.type_script_molecule_hex,
  cell_deps = EXCLUDED.cell_deps,
  enabled = TRUE;
`;
  execFileSync(
    "docker",
    ["exec", "-i", "infra-postgres-1", "psql", "-U", "fiberpay", "-d", "fiberpay", "-v", "ON_ERROR_STOP=1"],
    { input: sql, stdio: ["pipe", "inherit", "inherit"] },
  );
}

async function main(): Promise<void> {
  console.log("[devnet] Mining initial CKB devnet blocks...");
  await mineBlocks(14);

  const genesis = await resolveDevnetScriptsFromRpc(CKB_RPC_URL);
  console.log(`[devnet] genesis_hash=${genesis.genesisHash} xudt=${genesis.xudtCodeHash}`);

  const cccClient = new ccc.ClientPublicTestnet({
    url: CKB_RPC_URL,
    scripts: genesis.scripts,
  });
  const minerSigner = new ccc.SignerCkbPrivateKey(cccClient, GENESIS_MINER_KEY);
  const treasurySigner = new ccc.SignerCkbPrivateKey(cccClient, DEVNET_TREASURY_KEY);

  const hubClient = new FiberRpcClient({ rpcUrl: HUB_RPC_URL });
  const payerClient = new FiberRpcClient({ rpcUrl: PAYER_RPC_URL });
  const [hubInfo, payerInfo] = await Promise.all([hubClient.nodeInfo(), payerClient.nodeInfo()]);

  const hubLock = hubInfo.default_funding_lock_script;
  const payerLock = payerInfo.default_funding_lock_script;
  const minerObj = await minerSigner.getRecommendedAddressObj();
  const treasuryObj = await treasurySigner.getRecommendedAddressObj();

  const minerLock: Script = {
    code_hash: minerObj.script.codeHash.toLowerCase() as HexString,
    hash_type: minerObj.script.hashType,
    args: minerObj.script.args.toLowerCase() as HexString,
  };
  const treasuryLock: Script = {
    code_hash: treasuryObj.script.codeHash.toLowerCase() as HexString,
    hash_type: treasuryObj.script.hashType,
    args: treasuryObj.script.args.toLowerCase() as HexString,
  };

  const hubCccLock = ccc.Script.from({
    codeHash: hubLock.code_hash,
    hashType: hubLock.hash_type,
    args: hubLock.args,
  });
  const payerCccLock = ccc.Script.from({
    codeHash: payerLock.code_hash,
    hashType: payerLock.hash_type,
    args: payerLock.args,
  });

  const hubAddress = ccc.Address.fromScript(hubCccLock, cccClient).toString();
  const payerAddress = ccc.Address.fromScript(payerCccLock, cccClient).toString();
  const treasuryAddress = treasuryObj.toString();

  // 1. Fund CKB to hub, payer, and treasury (multiple UTXOs so parallel channel opens never contend)
  const [hubCkb, payerCkb, treasuryCkb] = await Promise.all([
    getWalletCkbBalance(cccClient, hubLock),
    getWalletCkbBalance(cccClient, payerLock),
    getWalletCkbBalance(cccClient, treasuryLock),
  ]);

  let ckbFundingTxHash: string | null = null;
  if (
    hubCkb < 40_000n * SHANNONS_PER_CKB ||
    payerCkb < 40_000n * SHANNONS_PER_CKB ||
    treasuryCkb < 40_000n * SHANNONS_PER_CKB
  ) {
    const tx = ccc.Transaction.from({
      outputs: [
        { capacity: 20_000n * SHANNONS_PER_CKB, lock: hubCccLock },
        { capacity: 20_000n * SHANNONS_PER_CKB, lock: hubCccLock },
        { capacity: 20_000n * SHANNONS_PER_CKB, lock: hubCccLock },
        { capacity: 20_000n * SHANNONS_PER_CKB, lock: payerCccLock },
        { capacity: 20_000n * SHANNONS_PER_CKB, lock: payerCccLock },
        { capacity: 20_000n * SHANNONS_PER_CKB, lock: payerCccLock },
        { capacity: 25_000n * SHANNONS_PER_CKB, lock: treasuryObj.script },
        { capacity: 25_000n * SHANNONS_PER_CKB, lock: treasuryObj.script },
      ],
      outputsData: Array(8).fill("0x"),
    });
    await tx.completeInputsByCapacity(minerSigner);
    await tx.completeFeeBy(minerSigner, 1000n);
    ckbFundingTxHash = await minerSigner.sendTransaction(tx);
    console.log(`[devnet] Sent CKB funding tx: ${ckbFundingTxHash}`);
    await waitTxCommitted(ckbFundingTxHash);
  } else {
    console.log("[devnet] CKB wallets already funded");
  }

  // 2. Mint and distribute real xUDT RUSD (owner = genesis miner lock)
  const rusdTypeScript = buildXudtTypeScript(genesis.xudtCodeHash, minerLock, "data2");
  const rusdMoleculeHex = encodeScriptMoleculeHex(rusdTypeScript);
  const rusdCccType = ccc.Script.from({
    codeHash: rusdTypeScript.code_hash,
    hashType: rusdTypeScript.hash_type,
    args: rusdTypeScript.args,
  });
  const rusdCellDeps = [
    {
      cell_dep: {
        out_point: { tx_hash: genesis.genesisTx0Hash, index: "0x9" as HexString },
        dep_type: "code" as const,
      },
    },
  ];

  const [hubRusd, payerRusd, treasuryRusd] = await Promise.all([
    getWalletUdtBalance(cccClient, hubLock, rusdTypeScript),
    getWalletUdtBalance(cccClient, payerLock, rusdTypeScript),
    getWalletUdtBalance(cccClient, treasuryLock, rusdTypeScript),
  ]);

  let rusdMintTxHash: string | null = null;
  if (
    hubRusd < 80_000n * RUSD_UNIT ||
    payerRusd < 80_000n * RUSD_UNIT ||
    treasuryRusd < 80_000n * RUSD_UNIT
  ) {
    const mintAmount = 100_000n * RUSD_UNIT;
    const udtData = ccc.hexFrom(ccc.numLeToBytes(mintAmount, 16));
    const tx = ccc.Transaction.from({
      cellDeps: [
        {
          outPoint: { txHash: genesis.genesisTx0Hash, index: 9 },
          depType: "code",
        },
      ],
      outputs: [
        { capacity: 200n * SHANNONS_PER_CKB, lock: hubCccLock, type: rusdCccType },
        { capacity: 200n * SHANNONS_PER_CKB, lock: payerCccLock, type: rusdCccType },
        { capacity: 200n * SHANNONS_PER_CKB, lock: treasuryObj.script, type: rusdCccType },
      ],
      outputsData: [udtData, udtData, udtData],
    });
    await tx.completeInputsByCapacity(minerSigner);
    await tx.completeFeeBy(minerSigner, 1000n);
    rusdMintTxHash = await minerSigner.sendTransaction(tx);
    console.log(`[devnet] Minted RUSD (100k each to hub/payer/treasury) tx: ${rusdMintTxHash}`);
    await waitTxCommitted(rusdMintTxHash);
  } else {
    console.log("[devnet] RUSD wallets already funded");
  }

  // 3. Connect fiber-payer -> fiber-hub
  const hubAddr = hubInfo.addresses[0];
  const peerIdMatch = hubAddr?.match(/\/p2p\/([^/]+)$/);
  if (!peerIdMatch) {
    throw new Error(`Could not extract peerId from fiber-hub addresses: ${JSON.stringify(hubInfo.addresses)}`);
  }
  const hubPeerId = peerIdMatch[1];
  const hubIp = resolveContainerIp("infra-fiber-hub-1");
  const dialAddress = hubIp
    ? `/ip4/${hubIp}/tcp/8228/p2p/${hubPeerId}`
    : `/dns4/fiber-hub/tcp/8228/p2p/${hubPeerId}`;

  await payerClient.connectPeer({ address: dialAddress, save: true });
  await sleep(1000);
  const peers = await payerClient.listPeers();
  console.log(`[devnet] fiber-payer peers (${peers.peers.length}): ${JSON.stringify(peers.peers)}`);

  // 4. Open REAL CKB (10,000 CKB) + REAL RUSD (50,000 RUSD) channels
  const ckbChannel = await openAndWaitChannel(
    payerClient,
    hubClient,
    hubInfo.pubkey,
    10_000n * SHANNONS_PER_CKB,
    undefined,
    "CKB",
  );
  const rusdChannel = await openAndWaitChannel(
    payerClient,
    hubClient,
    hubInfo.pubkey,
    50_000n * RUSD_UNIT,
    rusdTypeScript,
    "RUSD",
  );

  // Give gossip 2s to sync channel graph before send_payment
  await sleep(2500);

  // 5. Real CKB + RUSD payments from fiber-payer -> fiber-hub
  const ckbInv = await hubClient.newInvoice({
    amount: encodeU128Hex(100n * SHANNONS_PER_CKB),
    currency: "Fibd",
    description: "Devnet bootstrap CKB verification",
    payment_preimage: `0x${randomBytes(32).toString("hex")}`,
    expiry: encodeU64Hex(600n),
    hash_algorithm: "sha256",
  });
  await payerClient.sendPayment({ invoice: ckbInv.invoice_address });
  let ckbStatus = await hubClient.getInvoice(ckbInv.invoice.data.payment_hash);
  for (let i = 0; i < 30 && ckbStatus.status !== "Paid"; i += 1) {
    await sleep(300);
    ckbStatus = await hubClient.getInvoice(ckbInv.invoice.data.payment_hash);
  }
  if (ckbStatus.status !== "Paid") {
    throw new Error(`Devnet CKB payment did not reach Paid (status=${ckbStatus.status})`);
  }
  console.log(`[devnet] Real CKB payment Paid! hash=${ckbInv.invoice.data.payment_hash}`);

  const rusdInv = await hubClient.newInvoice({
    amount: encodeU128Hex(25n * RUSD_UNIT),
    currency: "Fibd",
    description: "Devnet bootstrap RUSD verification",
    payment_preimage: `0x${randomBytes(32).toString("hex")}`,
    expiry: encodeU64Hex(600n),
    udt_type_script: rusdTypeScript,
    hash_algorithm: "sha256",
  });
  await payerClient.sendPayment({ invoice: rusdInv.invoice_address });
  let rusdStatus = await hubClient.getInvoice(rusdInv.invoice.data.payment_hash);
  for (let i = 0; i < 30 && rusdStatus.status !== "Paid"; i += 1) {
    await sleep(300);
    rusdStatus = await hubClient.getInvoice(rusdInv.invoice.data.payment_hash);
  }
  if (rusdStatus.status !== "Paid") {
    throw new Error(`Devnet RUSD payment did not reach Paid (status=${rusdStatus.status})`);
  }
  console.log(`[devnet] Real RUSD payment Paid! hash=${rusdInv.invoice.data.payment_hash}`);

  // 6. Upsert devnet RUSD in Postgres assets_whitelist
  upsertPostgresRusdAsset(rusdTypeScript, rusdMoleculeHex, rusdCellDeps);
  console.log("[devnet] Upserted live devnet RUSD into Postgres assets_whitelist");

  // 7. Save infra/devnet-state.json (merge existing lightning block if present)
  const statePath = resolve(process.cwd(), "infra/devnet-state.json");
  let existingState: Record<string, unknown> = {};
  if (existsSync(statePath)) {
    existingState = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
  }
  const devnetState = {
    ...existingState,
    network: "devnet",
    updated_at: new Date().toISOString(),
    ckb: {
      rpc_url: CKB_RPC_URL,
      genesis_hash: genesis.genesisHash,
      genesis_tx0_hash: genesis.genesisTx0Hash,
      genesis_tx1_hash: genesis.genesisTx1Hash,
      xudt_code_hash: genesis.xudtCodeHash,
      ckb_funding_tx_hash: ckbFundingTxHash,
      rusd_mint_tx_hash: rusdMintTxHash,
      miner_address: minerAddressFrom(minerObj),
      treasury_address: treasuryAddress,
      hub_address: hubAddress,
      payer_address: payerAddress,
    },
    rusd: {
      symbol: "RUSD",
      decimals: 8,
      type_script: rusdTypeScript,
      type_script_molecule_hex: rusdMoleculeHex,
      cell_deps: rusdCellDeps,
    },
    fiber: {
      currency: "Fibd",
      hub_rpc_url: HUB_RPC_URL,
      hub_pubkey: hubInfo.pubkey,
      hub_node_name: hubInfo.node_name,
      payer_rpc_url: PAYER_RPC_URL,
      payer_pubkey: payerInfo.pubkey,
      payer_node_name: payerInfo.node_name,
      dial_address: dialAddress,
      ckb_channel: ckbChannel,
      rusd_channel: rusdChannel,
      smoke_payments: {
        ckb_payment_hash: ckbInv.invoice.data.payment_hash,
        ckb_status: ckbStatus.status,
        rusd_payment_hash: rusdInv.invoice.data.payment_hash,
        rusd_status: rusdStatus.status,
      },
    },
  };
  writeFileSync(statePath, `${JSON.stringify(devnetState, null, 2)}\n`, "utf8");

  // 8. Update gitignored .env with devnet endpoints + CKB_PAYOUT_PRIVATE_KEY
  upsertEnvFile({
    FIBER_CURRENCY: "Fibd",
    FIBER_RPC_URL: HUB_RPC_URL,
    FIBER_PAYER_RPC_URL: PAYER_RPC_URL,
    CKB_NETWORK: "devnet",
    CKB_RPC_URL,
    CKB_PAYOUT_PRIVATE_KEY: DEVNET_TREASURY_KEY,
    LND_REST_URL: process.env.LND_REST_URL || "http://127.0.0.1:18080",
    LND_CUSTOMER_REST_URL: process.env.LND_CUSTOMER_REST_URL || "http://127.0.0.1:18082",
    RUSD_CODE_HASH: rusdTypeScript.code_hash,
    RUSD_HASH_TYPE: rusdTypeScript.hash_type,
    RUSD_ARGS: rusdTypeScript.args,
    RUSD_MOLECULE_HEX: rusdMoleculeHex,
  });

  console.log("[devnet] Bootstrap complete -> infra/devnet-state.json + .env updated.");
}

function minerAddressFrom(addr: ccc.Address): string {
  return addr.toString();
}

main().catch((err) => {
  console.error("[devnet] Bootstrap failed:", err);
  process.exit(1);
});
