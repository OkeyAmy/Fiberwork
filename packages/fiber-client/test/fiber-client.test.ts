import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AssetRegistry,
  CkbL1PayoutClient,
  DEFAULT_ASSETS,
  FiberRpcClient,
  FiberRpcError,
  type HexString,
  MAX_UINT128,
  MAX_UINT64,
  type Script,
  TESTNET_RUSD_MOLECULE_HEX,
  TESTNET_RUSD_SCRIPT,
  type UdtDep,
  ccc,
  createRusdAssetDefinition,
  decodeScriptMoleculeHex,
  decodeU128Hex,
  decodeU64Hex,
  encodeScriptMoleculeHex,
  encodeU128Hex,
  encodeU64Hex,
  extractInvoiceAttrs,
  extractUdtScriptHexFromInvoice,
  scriptsEqual,
} from "../src/index.js";

interface DevnetState {
  ckb: {
    rpc_url: string;
    genesis_hash: HexString;
    hub_address: string;
    payer_address: string;
    treasury_address: string;
  };
  rusd: {
    type_script: Script;
    type_script_molecule_hex: HexString;
    cell_deps: UdtDep[];
  };
  fiber: {
    currency: "Fibd";
    hub_rpc_url: string;
    hub_pubkey: string;
    payer_rpc_url: string;
    payer_pubkey: string;
    ckb_channel: { channelId: HexString };
    rusd_channel: { channelId: HexString };
  };
}

function loadRepoRoot(): string {
  return resolve(__dirname, "../../..");
}

function loadDevnetState(): DevnetState {
  const path = resolve(loadRepoRoot(), "infra/devnet-state.json");
  if (!existsSync(path)) {
    throw new Error(`Missing ${path}; run infra/scripts/bootstrap-devnet.ts first`);
  }
  return JSON.parse(readFileSync(path, "utf8")) as DevnetState;
}

function loadEnvValue(key: string): string {
  if (process.env[key]) {
    return process.env[key]!;
  }
  const envPath = resolve(loadRepoRoot(), ".env");
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      if (line.startsWith(`${key}=`)) {
        return line.slice(key.length + 1).trim();
      }
    }
  }
  throw new Error(`Missing ${key} in environment or .env`);
}

async function mineDevnetAndConfirmTx(ckbRpcUrl: string, txHash: string): Promise<string> {
  const rpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    const res = await fetch(ckbRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await res.json()) as { result: T };
    return body.result;
  };

  for (let i = 0; i < 20; i += 1) {
    await rpc("generate_block", []);
    const tx = await rpc<{ tx_status: { status: string } } | null>("get_transaction", [txHash]);
    if (tx?.tx_status.status === "committed") {
      // Wait for CKB indexer tip to catch up with mined blocks
      const tipHex = await rpc<string>("get_tip_block_number", []);
      const tip = BigInt(tipHex);
      for (let j = 0; j < 20; j += 1) {
        const idx = await rpc<{ block_number: string } | null>("get_indexer_tip", []);
        if (idx && BigInt(idx.block_number) >= tip) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      return tx.tx_status.status;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Transaction ${txHash} did not commit on devnet`);
}

describe("uint128 and uint64 hex codecs", () => {
  it("encodes and decodes uint128 values accurately", () => {
    expect(encodeU128Hex(0n)).toBe("0x0");
    expect(encodeU128Hex(1_000_000_000n)).toBe("0x3b9aca00");
    expect(encodeU128Hex("100000000")).toBe("0x5f5e100");
    expect(encodeU128Hex(MAX_UINT128)).toBe("0xffffffffffffffffffffffffffffffff");

    expect(decodeU128Hex("0x0")).toBe(0n);
    expect(decodeU128Hex("0x3b9aca00")).toBe(1_000_000_000n);
    expect(decodeU128Hex("0xffffffffffffffffffffffffffffffff")).toBe(MAX_UINT128);
  });

  it("rejects out-of-range or malformed uint128 and uint64 values", () => {
    expect(() => encodeU128Hex(-1n)).toThrow(RangeError);
    expect(() => encodeU128Hex(MAX_UINT128 + 1n)).toThrow(RangeError);
    expect(() => decodeU128Hex("1234")).toThrow(TypeError);
    expect(() => decodeU128Hex("0x100000000000000000000000000000000")).toThrow(RangeError);

    expect(encodeU64Hex(900)).toBe("0x384");
    expect(decodeU64Hex("0x384")).toBe(900n);
    expect(decodeU64Hex("0xffffffffffffffff")).toBe(MAX_UINT64);
    expect(() => encodeU64Hex(MAX_UINT64 + 1n)).toThrow(RangeError);
  });
});

describe("AssetRegistry and Molecule script codecs (@ckb-ccc/core)", () => {
  it("encodes and decodes both testnet and live devnet RUSD Molecule bytes", () => {
    const devnet = loadDevnetState();
    const testnetEncoded = encodeScriptMoleculeHex(TESTNET_RUSD_SCRIPT);
    expect(testnetEncoded).toBe(TESTNET_RUSD_MOLECULE_HEX);
    expect(decodeScriptMoleculeHex(testnetEncoded)).toEqual(TESTNET_RUSD_SCRIPT);

    const devnetEncoded = encodeScriptMoleculeHex(devnet.rusd.type_script);
    expect(devnetEncoded).toBe(devnet.rusd.type_script_molecule_hex);
    expect(decodeScriptMoleculeHex(devnetEncoded)).toEqual(devnet.rusd.type_script);
    expect(scriptsEqual(decodeScriptMoleculeHex(devnetEncoded), devnet.rusd.type_script)).toBe(true);
    expect(scriptsEqual(null, null)).toBe(true);
    expect(scriptsEqual(devnet.rusd.type_script, null)).toBe(false);
  });

  it("resolves assets and converts integer units cleanly", () => {
    const devnet = loadDevnetState();
    const registry = new AssetRegistry([
      DEFAULT_ASSETS[0],
      createRusdAssetDefinition(devnet.rusd.type_script, devnet.rusd.cell_deps, "Devnet RUSD"),
    ]);
    expect(registry.require("CKB").moleculeHex).toBeNull();
    expect(registry.require("rusd").moleculeHex).toBe(devnet.rusd.type_script_molecule_hex);
    expect(registry.resolveByMoleculeHex(devnet.rusd.type_script_molecule_hex)?.symbol).toBe("RUSD");
    expect(registry.parseUnits("RUSD", "12.34567890")).toBe(1_234_567_890n);
    expect(registry.formatUnits("RUSD", 1_234_567_890n)).toBe("12.3456789");
  });

  it("extracts invoice attributes from live fnn snake_case and PascalCase", () => {
    const devnet = loadDevnetState();
    const attrs = extractInvoiceAttrs({
      currency: "Fibd",
      amount: "0x5f5e100",
      data: {
        timestamp: "0x1a27ee45203",
        payment_hash: `0x${"11".repeat(32)}`,
        attrs: [
          { expiry_time: "0x384" },
          { udt_script: devnet.rusd.type_script_molecule_hex },
          { payee_public_key: devnet.fiber.hub_pubkey },
          { hash_algorithm: "sha256" },
        ],
      },
    });
    expect(attrs.udtScriptHex).toBe(devnet.rusd.type_script_molecule_hex);
    expect(attrs.udtScript).toEqual(devnet.rusd.type_script);
    expect(attrs.expirySeconds).toBe(900n);
    expect(
      extractUdtScriptHexFromInvoice({
        currency: "Fibd",
        amount: "0x5f5e100",
        data: {
          timestamp: "0x1a27ee45203",
          payment_hash: `0x${"22".repeat(32)}`,
          attrs: [{ UdtScript: devnet.rusd.type_script_molecule_hex }],
        },
      }),
    ).toBe(devnet.rusd.type_script_molecule_hex);
  });
});

describe("live CkbL1PayoutClient devnet broadcasts (@ckb-ccc/core)", () => {
  it("validates devnet ckt addresses and rejects malformed or mainnet addresses", async () => {
    const devnet = loadDevnetState();
    const payout = new CkbL1PayoutClient({
      network: "devnet",
      rpcUrl: devnet.ckb.rpc_url,
    });
    const valid = await payout.validateAddress(devnet.ckb.hub_address);
    expect(valid.valid).toBe(true);
    if (valid.valid) expect(valid.prefix).toBe("ckt");

    const mainnetAddr = await new ccc.SignerCkbPrivateKey(
      new ccc.ClientPublicMainnet({ url: "https://mainnet.ckbapp.dev/" }),
      `0x${"11".repeat(32)}`,
    ).getRecommendedAddress();
    expect((await payout.validateAddress(mainnetAddr)).valid).toBe(false);
    expect((await payout.validateAddress("ckt1invalidaddr")).valid).toBe(false);

    await expect(
      payout.buildUnsignedPayoutTx({
        toAddress: devnet.ckb.hub_address,
        assetSymbol: "CKB",
        amount: 60_00000000n,
      }),
    ).rejects.toThrow(/minimum occupied capacity/);
  });

  it("broadcasts REAL CKB and REAL RUSD xUDT L1 payouts on ckb-devnet and confirms commitment", async () => {
    const devnet = loadDevnetState();
    const privateKey = loadEnvValue("CKB_PAYOUT_PRIVATE_KEY");
    const registry = new AssetRegistry([
      DEFAULT_ASSETS[0],
      createRusdAssetDefinition(devnet.rusd.type_script, devnet.rusd.cell_deps, "Devnet RUSD"),
    ]);

    const payout = new CkbL1PayoutClient({
      network: "devnet",
      rpcUrl: devnet.ckb.rpc_url,
      privateKey,
      assetRegistry: registry,
    });

    // Real CKB L1 transfer
    const ckbRes = await payout.executePayout({
      toAddress: devnet.ckb.hub_address,
      assetSymbol: "CKB",
      amount: 100_00000000n,
    });
    expect(ckbRes.mode).toBe("LIVE");
    expect(ckbRes.executionStatus).toBe("broadcast");
    expect(ckbRes.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    const ckbTxStatus = await mineDevnetAndConfirmTx(devnet.ckb.rpc_url, ckbRes.txHash!);
    expect(ckbTxStatus).toBe("committed");

    // Real RUSD xUDT L1 transfer (with real UDT change output)
    const rusdRes = await payout.executePayout({
      toAddress: devnet.ckb.hub_address,
      assetSymbol: "RUSD",
      amount: 10_00000000n,
    });
    expect(rusdRes.mode).toBe("LIVE");
    expect(rusdRes.executionStatus).toBe("broadcast");
    expect(rusdRes.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    const rusdTxStatus = await mineDevnetAndConfirmTx(devnet.ckb.rpc_url, rusdRes.txHash!);
    expect(rusdTxStatus).toBe("committed");
  }, 30_000);
});

describe("live multi-node fnn v0.11.0-rc2 devnet RPC integration", () => {
  it("verifies nodeInfo, ChannelReady CKB + RUSD channels, and real CKB + RUSD payments", async () => {
    const devnet = loadDevnetState();
    const hub = new FiberRpcClient({ rpcUrl: devnet.fiber.hub_rpc_url });
    const payer = new FiberRpcClient({ rpcUrl: devnet.fiber.payer_rpc_url });

    const [hubInfo, payerInfo] = await Promise.all([hub.nodeInfo(), payer.nodeInfo()]);
    expect(hubInfo.version).toBe("0.11.0-rc2");
    expect(hubInfo.node_name).toBe("fiberpay-platform-hub");
    expect(hubInfo.chain_hash).toBe(devnet.ckb.genesis_hash);
    expect(payerInfo.version).toBe("0.11.0-rc2");
    expect(payerInfo.node_name).toBe("fiberpay-customer-wallet");

    const peers = await payer.listPeers();
    expect(peers.peers.some((p) => p.pubkey === hubInfo.pubkey)).toBe(true);

    const payerChans = await payer.listChannels({});
    expect(
      payerChans.channels.some(
        (c) => c.state.state_name === "ChannelReady" && !c.funding_udt_type_script,
      ),
    ).toBe(true);
    expect(
      payerChans.channels.some(
        (c) =>
          c.state.state_name === "ChannelReady" &&
          scriptsEqual(c.funding_udt_type_script, devnet.rusd.type_script),
      ),
    ).toBe(true);

    // Real CKB invoice + live send_payment -> Paid
    const ckbInv = await hub.newInvoice({
      amount: encodeU128Hex(50_00000000n),
      currency: "Fibd",
      description: "Live devnet CKB vitest payment",
      payment_preimage: `0x${randomBytes(32).toString("hex")}`,
      expiry: encodeU64Hex(600n),
      hash_algorithm: "sha256",
      allow_mpp: true,
      allow_trampoline_routing: true,
    });
    const ckbParsed = await hub.parseInvoice(ckbInv.invoice_address);
    const ckbAttrs = extractInvoiceAttrs(ckbParsed.invoice);
    expect(ckbAttrs.udtScriptHex).toBeNull();
    expect(ckbAttrs.payeePublicKey).toBe(hubInfo.pubkey);

    await payer.sendPayment({ invoice: ckbInv.invoice_address });
    let ckbGet = await hub.getInvoice(ckbInv.invoice.data.payment_hash);
    for (let i = 0; i < 30 && ckbGet.status !== "Paid"; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      ckbGet = await hub.getInvoice(ckbInv.invoice.data.payment_hash);
    }
    expect(ckbGet.status).toBe("Paid");
    expect((await payer.getPayment(ckbInv.invoice.data.payment_hash)).status).toBe("Success");

    // Real RUSD invoice + live send_payment -> Paid
    const rusdInv = await hub.newInvoice({
      amount: encodeU128Hex(15_00000000n),
      currency: "Fibd",
      description: "Live devnet RUSD vitest payment",
      payment_preimage: `0x${randomBytes(32).toString("hex")}`,
      expiry: encodeU64Hex(600n),
      udt_type_script: devnet.rusd.type_script,
      hash_algorithm: "sha256",
      allow_mpp: true,
      allow_trampoline_routing: true,
    });
    const rusdParsed = await hub.parseInvoice(rusdInv.invoice_address);
    const rusdAttrs = extractInvoiceAttrs(rusdParsed.invoice);
    expect(rusdAttrs.udtScriptHex).toBe(devnet.rusd.type_script_molecule_hex);

    await payer.sendPayment({ invoice: rusdInv.invoice_address });
    let rusdGet = await hub.getInvoice(rusdInv.invoice.data.payment_hash);
    for (let i = 0; i < 30 && rusdGet.status !== "Paid"; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      rusdGet = await hub.getInvoice(rusdInv.invoice.data.payment_hash);
    }
    expect(rusdGet.status).toBe("Paid");
    expect((await payer.getPayment(rusdInv.invoice.data.payment_hash)).status).toBe("Success");
  }, 30_000);

  it("executes real hold invoice Open -> Received -> settle_invoice -> Paid and cancel_invoice", async () => {
    const devnet = loadDevnetState();
    const hub = new FiberRpcClient({ rpcUrl: devnet.fiber.hub_rpc_url });
    const payer = new FiberRpcClient({ rpcUrl: devnet.fiber.payer_rpc_url });

    // Real hold invoice (payment_hash only)
    const preimage = randomBytes(32);
    const paymentHash = `0x${createHash("sha256").update(preimage).digest("hex")}` as HexString;
    const preimageHex = `0x${preimage.toString("hex")}` as HexString;

    const holdInv = await hub.newInvoice({
      amount: encodeU128Hex(5_00000000n),
      currency: "Fibd",
      description: "Live devnet RUSD hold invoice",
      payment_hash: paymentHash,
      expiry: encodeU64Hex(600n),
      udt_type_script: devnet.rusd.type_script,
      hash_algorithm: "sha256",
    });
    expect((await hub.getInvoice(paymentHash)).status).toBe("Open");

    // Cannot settle while Open
    await expect(
      hub.settleInvoice({ payment_hash: paymentHash, payment_preimage: preimageHex }),
    ).rejects.toBeInstanceOf(FiberRpcError);

    // Trigger real incoming TLC from fiber-payer (held in Received until settled)
    const sendPromise = payer.sendPayment({ invoice: holdInv.invoice_address });

    let receivedStatus = (await hub.getInvoice(paymentHash)).status;
    for (let i = 0; i < 40 && receivedStatus !== "Received"; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      receivedStatus = (await hub.getInvoice(paymentHash)).status;
    }
    expect(receivedStatus).toBe("Received");

    // Settle held invoice with preimage
    await hub.settleInvoice({ payment_hash: paymentHash, payment_preimage: preimageHex });
    await sendPromise;

    let finalStatus = (await hub.getInvoice(paymentHash)).status;
    for (let i = 0; i < 30 && finalStatus !== "Paid"; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      finalStatus = (await hub.getInvoice(paymentHash)).status;
    }
    expect(finalStatus).toBe("Paid");
    expect((await payer.getPayment(paymentHash)).status).toBe("Success");

    // Real cancel_invoice
    const cancelInv = await hub.newInvoice({
      amount: encodeU128Hex(1_00000000n),
      currency: "Fibd",
      description: "Live devnet cancel check",
      payment_preimage: `0x${randomBytes(32).toString("hex")}`,
      expiry: encodeU64Hex(300n),
      hash_algorithm: "sha256",
    });
    const cancelled = await hub.cancelInvoice(cancelInv.invoice.data.payment_hash);
    expect(cancelled.status).toBe("Cancelled");
  }, 30_000);
});
