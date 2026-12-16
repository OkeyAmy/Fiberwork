import { ccc } from "@ckb-ccc/core";
import { TESTNET_SCRIPTS } from "@ckb-ccc/core/advancedBarrel";
import { AssetRegistry, type AssetDefinition } from "./assets.js";
import {
  Bytes32HexSchema,
  type HexString,
  type Script,
  type UdtDep,
} from "./types.js";

export type CkbPayoutNetwork = "devnet" | "testnet" | "mainnet";
export type CkbPayoutMode = "LIVE" | "DRY_RUN";
export type CkbPayoutExecutionStatus = "broadcast" | "dry_run_unfunded";

export interface CkbPayoutConfig {
  rpcUrl?: string;
  network?: CkbPayoutNetwork;
  privateKey?: string;
  feeRate?: bigint;
  client?: ccc.Client;
  scripts?: Partial<Record<ccc.KnownScript, ccc.ScriptInfoLike>>;
  assetRegistry?: AssetRegistry;
}

export interface CkbPayoutRequest {
  toAddress: string;
  assetSymbol: string;
  amount: bigint;
  cellDeps?: readonly UdtDep[];
}

export type AddressValidationResult =
  | {
      valid: true;
      address: string;
      prefix: string;
      script: Script;
    }
  | {
      valid: false;
      error: string;
    };

export interface BuiltPayoutTransaction {
  tx: ccc.Transaction;
  asset: AssetDefinition;
  toLockScript: Script;
  capacityShannons: bigint;
  unresolvedTypeIds: Script[];
}

export interface CkbPayoutResult {
  mode: CkbPayoutMode;
  executionStatus: CkbPayoutExecutionStatus;
  txHash: HexString | null;
  unsignedTxHash: HexString;
  unsignedTxJson: string;
  fromAddress: string | null;
  toAddress: string;
  toLockScript: Script;
  assetSymbol: string;
  amount: string;
  capacityShannons: string;
  reason?: string;
}

const DEFAULT_DEVNET_RPC = "http://127.0.0.1:8114";
const DEFAULT_TESTNET_RPC = "https://testnet.ckbapp.dev/";
const DEFAULT_MAINNET_RPC = "https://mainnet.ckbapp.dev/";

interface GenesisRpcScript {
  code_hash: HexString;
  hash_type: "data" | "type" | "data1" | "data2";
  args: HexString;
}

interface GenesisBlockRpcResponse {
  result?: {
    header: { hash: HexString };
    transactions: Array<{
      hash: HexString;
      outputs: Array<{ capacity: HexString; lock: GenesisRpcScript; type?: GenesisRpcScript | null }>;
      outputs_data: HexString[];
    }>;
  };
  error?: { code: number; message: string };
}

export interface DevnetGenesisScriptsResult {
  genesisHash: HexString;
  genesisTx0Hash: HexString;
  genesisTx1Hash: HexString;
  xudtCodeHash: HexString;
  sudtCodeHash: HexString;
  scripts: Partial<Record<ccc.KnownScript, ccc.ScriptInfoLike>>;
}

export async function resolveDevnetScriptsFromRpc(
  rpcUrl: string = DEFAULT_DEVNET_RPC,
): Promise<DevnetGenesisScriptsResult> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "get_block_by_number",
      params: ["0x0"],
    }),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch devnet genesis block from ${rpcUrl}: HTTP ${res.status}`);
  }
  const payload = (await res.json()) as GenesisBlockRpcResponse;
  if (payload.error || !payload.result) {
    throw new Error(
      `CKB RPC get_block_by_number(0x0) failed: ${payload.error?.message ?? "empty result"}`,
    );
  }

  const block = payload.result;
  const tx0 = block.transactions[0];
  const tx1 = block.transactions[1];
  if (!tx0 || !tx1) {
    throw new Error("Devnet genesis block missing tx0 or tx1");
  }

  const secpType = tx0.outputs[1]?.type;
  const daoType = tx0.outputs[2]?.type;
  const multisigType = tx0.outputs[4]?.type;
  if (!secpType || !daoType || !multisigType) {
    throw new Error("Devnet genesis tx0 missing expected system cell type scripts");
  }

  const toTypeHash = (s: GenesisRpcScript) =>
    ccc.Script.from({
      codeHash: s.code_hash,
      hashType: s.hash_type,
      args: s.args,
    }).hash();

  const sudtCodeHash = ccc.hashCkb(tx0.outputs_data[8]).toLowerCase() as HexString;
  const xudtCodeHash = ccc.hashCkb(tx0.outputs_data[9]).toLowerCase() as HexString;

  const scripts: Partial<Record<ccc.KnownScript, ccc.ScriptInfoLike>> = {
    ...TESTNET_SCRIPTS,
    [ccc.KnownScript.Secp256k1Blake160]: {
      codeHash: toTypeHash(secpType),
      hashType: "type",
      cellDeps: [
        {
          cellDep: {
            outPoint: { txHash: tx1.hash, index: 0 },
            depType: "depGroup",
          },
        },
      ],
    },
    [ccc.KnownScript.Secp256k1Multisig]: {
      codeHash: toTypeHash(multisigType),
      hashType: "type",
      cellDeps: [
        {
          cellDep: {
            outPoint: { txHash: tx1.hash, index: 1 },
            depType: "depGroup",
          },
        },
      ],
    },
    [ccc.KnownScript.NervosDao]: {
      codeHash: toTypeHash(daoType),
      hashType: "type",
      cellDeps: [
        {
          cellDep: {
            outPoint: { txHash: tx0.hash, index: 2 },
            depType: "code",
          },
        },
      ],
    },
    [ccc.KnownScript.SUdt]: {
      codeHash: sudtCodeHash,
      hashType: "data2",
      cellDeps: [
        {
          cellDep: {
            outPoint: { txHash: tx0.hash, index: 8 },
            depType: "code",
          },
        },
      ],
    },
    [ccc.KnownScript.XUdt]: {
      codeHash: xudtCodeHash,
      hashType: "data2",
      cellDeps: [
        {
          cellDep: {
            outPoint: { txHash: tx0.hash, index: 9 },
            depType: "code",
          },
        },
      ],
    },
  };

  return {
    genesisHash: block.header.hash.toLowerCase() as HexString,
    genesisTx0Hash: tx0.hash.toLowerCase() as HexString,
    genesisTx1Hash: tx1.hash.toLowerCase() as HexString,
    xudtCodeHash,
    sudtCodeHash,
    scripts,
  };
}

export class CkbL1PayoutClient {
  readonly network: CkbPayoutNetwork;
  readonly rpcUrl: string;
  readonly client: ccc.Client;
  readonly assetRegistry: AssetRegistry;
  private readonly privateKey?: HexString;
  private readonly feeRate: bigint;
  private readonly customClientProvided: boolean;
  private resolvedDevnetClient?: ccc.Client;

  constructor(config: CkbPayoutConfig = {}) {
    this.network = config.network ?? "devnet";
    this.rpcUrl =
      config.rpcUrl ??
      (this.network === "devnet"
        ? DEFAULT_DEVNET_RPC
        : this.network === "testnet"
          ? DEFAULT_TESTNET_RPC
          : DEFAULT_MAINNET_RPC);
    this.customClientProvided = Boolean(config.client || config.scripts);
    this.client =
      config.client ??
      (this.network === "mainnet"
        ? new ccc.ClientPublicMainnet({ url: this.rpcUrl, scripts: config.scripts })
        : new ccc.ClientPublicTestnet({ url: this.rpcUrl, scripts: config.scripts }));
    this.assetRegistry = config.assetRegistry ?? new AssetRegistry();
    this.feeRate = config.feeRate ?? 1000n;

    const trimmedKey = config.privateKey?.trim();
    if (trimmedKey) {
      this.privateKey = Bytes32HexSchema.parse(trimmedKey);
    }
  }

  async getActiveClient(): Promise<ccc.Client> {
    if (this.network !== "devnet" || this.customClientProvided) {
      return this.client;
    }
    if (!this.resolvedDevnetClient) {
      const genesis = await resolveDevnetScriptsFromRpc(this.rpcUrl);
      this.resolvedDevnetClient = new ccc.ClientPublicTestnet({
        url: this.rpcUrl,
        scripts: genesis.scripts,
      });
    }
    return this.resolvedDevnetClient;
  }

  async validateAddress(address: string): Promise<AddressValidationResult> {
    try {
      const parsed = await ccc.Address.fromString(address.trim(), this.client);
      return {
        valid: true,
        address: parsed.toString(),
        prefix: parsed.prefix,
        script: {
          code_hash: parsed.script.codeHash.toLowerCase() as HexString,
          hash_type: parsed.script.hashType,
          args: parsed.script.args.toLowerCase() as HexString,
        },
      };
    } catch (error) {
      return {
        valid: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async buildUnsignedPayoutTx(request: CkbPayoutRequest): Promise<BuiltPayoutTransaction> {
    if (request.amount <= 0n) {
      throw new RangeError("Payout amount must be greater than zero");
    }

    const addressCheck = await this.validateAddress(request.toAddress);
    if (!addressCheck.valid) {
      throw new Error(`Invalid CKB ${this.network} address: ${addressCheck.error}`);
    }

    const asset = this.assetRegistry.require(request.assetSymbol);
    const lock = ccc.Script.from({
      codeHash: addressCheck.script.code_hash,
      hashType: addressCheck.script.hash_type,
      args: addressCheck.script.args,
    });

    if (!asset.typeScript) {
      const output = ccc.CellOutput.from({ capacity: 0n, lock });
      const minCapacity = ccc.fixedPointFrom(output.occupiedSize);
      if (request.amount < minCapacity) {
        throw new RangeError(
          `CKB payout amount (${request.amount} shannons) is below cell minimum occupied capacity (${minCapacity} shannons)`,
        );
      }

      const tx = ccc.Transaction.from({
        outputs: [{ capacity: request.amount, lock }],
        outputsData: ["0x"],
      });

      return {
        tx,
        asset,
        toLockScript: addressCheck.script,
        capacityShannons: request.amount,
        unresolvedTypeIds: [],
      };
    }

    const typeScript = ccc.Script.from({
      codeHash: asset.typeScript.code_hash,
      hashType: asset.typeScript.hash_type,
      args: asset.typeScript.args,
    });
    const udtData = ccc.hexFrom(ccc.numLeToBytes(request.amount, 16));
    const udtOutput = ccc.CellOutput.from({ capacity: 0n, lock, type: typeScript });
    const capacityShannons = ccc.fixedPointFrom(udtOutput.occupiedSize + 16);

    const tx = ccc.Transaction.from({
      outputs: [{ capacity: capacityShannons, lock, type: typeScript }],
      outputsData: [udtData],
    });

    const deps = request.cellDeps ?? asset.cellDeps;
    const unresolvedTypeIds: Script[] = [];
    for (const dep of deps) {
      if (dep.cell_dep) {
        tx.addCellDeps({
          outPoint: {
            txHash: dep.cell_dep.out_point.tx_hash,
            index: dep.cell_dep.out_point.index,
          },
          depType: dep.cell_dep.dep_type === "dep_group" ? "depGroup" : "code",
        });
      }
      if (dep.type_id) {
        unresolvedTypeIds.push(dep.type_id);
      }
    }

    return {
      tx,
      asset,
      toLockScript: addressCheck.script,
      capacityShannons,
      unresolvedTypeIds,
    };
  }

  private async resolveTypeIdDeps(
    activeClient: ccc.Client,
    tx: ccc.Transaction,
    typeIds: Script[],
  ): Promise<void> {
    for (const typeId of typeIds) {
      const cells = activeClient.findCellsByType(
        {
          codeHash: typeId.code_hash,
          hashType: typeId.hash_type,
          args: typeId.args,
        },
        true,
        undefined,
        1,
      );
      for await (const cell of cells) {
        tx.addCellDeps({
          outPoint: cell.outPoint,
          depType: "code",
        });
        break;
      }
    }
  }

  async executePayout(request: CkbPayoutRequest): Promise<CkbPayoutResult> {
    const built = await this.buildUnsignedPayoutTx(request);
    const { tx, asset, toLockScript, capacityShannons, unresolvedTypeIds } = built;

    if (!this.privateKey) {
      return {
        mode: "DRY_RUN",
        executionStatus: "dry_run_unfunded",
        txHash: null,
        unsignedTxHash: tx.hash().toLowerCase() as HexString,
        unsignedTxJson: tx.stringify(),
        fromAddress: null,
        toAddress: request.toAddress.trim(),
        toLockScript,
        assetSymbol: asset.symbol,
        amount: request.amount.toString(),
        capacityShannons: capacityShannons.toString(),
        reason: "CKB_PAYOUT_PRIVATE_KEY is not configured; returning unsigned transaction skeleton",
      };
    }

    const activeClient = await this.getActiveClient();
    const signer = new ccc.SignerCkbPrivateKey(activeClient, this.privateKey);
    const fromAddress = await signer.getRecommendedAddress();

    try {
      if (asset.typeScript) {
        if (unresolvedTypeIds.length > 0) {
          await this.resolveTypeIdDeps(activeClient, tx, unresolvedTypeIds);
        }
        const udtType = ccc.Script.from({
          codeHash: asset.typeScript.code_hash,
          hashType: asset.typeScript.hash_type,
          args: asset.typeScript.args,
        });
        await tx.completeInputsByUdt(signer, udtType);
        const inputsUdt = await tx.getInputsUdtBalance(activeClient, udtType);
        if (inputsUdt > request.amount) {
          const changeUdt = inputsUdt - request.amount;
          const { script: changeLock } = await signer.getRecommendedAddressObj();
          const changeOut = ccc.CellOutput.from({ capacity: 0n, lock: changeLock, type: udtType });
          const changeCap = ccc.fixedPointFrom(changeOut.occupiedSize + 16);
          tx.addOutput(
            { capacity: changeCap, lock: changeLock, type: udtType },
            ccc.hexFrom(ccc.numLeToBytes(changeUdt, 16)),
          );
        }
      }
      await tx.completeInputsByCapacity(signer);
      await tx.completeFeeBy(signer, this.feeRate);
      const txHash = (await signer.sendTransaction(tx)).toLowerCase() as HexString;
      return {
        mode: "LIVE",
        executionStatus: "broadcast",
        txHash,
        unsignedTxHash: tx.hash().toLowerCase() as HexString,
        unsignedTxJson: tx.stringify(),
        fromAddress,
        toAddress: request.toAddress.trim(),
        toLockScript,
        assetSymbol: asset.symbol,
        amount: request.amount.toString(),
        capacityShannons: capacityShannons.toString(),
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (
        error instanceof ccc.ErrorTransactionInsufficientCapacity ||
        error instanceof ccc.ErrorTransactionInsufficientCoin ||
        /insufficient/i.test(reason)
      ) {
        return {
          mode: "DRY_RUN",
          executionStatus: "dry_run_unfunded",
          txHash: null,
          unsignedTxHash: tx.hash().toLowerCase() as HexString,
          unsignedTxJson: tx.stringify(),
          fromAddress,
          toAddress: request.toAddress.trim(),
          toLockScript,
          assetSymbol: asset.symbol,
          amount: request.amount.toString(),
          capacityShannons: capacityShannons.toString(),
          reason: `Payer wallet ${fromAddress} unfunded on ${this.network}: ${reason}`,
        };
      }
      throw error;
    }
  }
}
