import { ccc } from "@ckb-ccc/core";
import {
  type CkbInvoice,
  type HashType,
  type HexString,
  type Pubkey,
  type Script,
  ScriptSchema,
  type UdtDep,
  decodeU64Hex,
  normalizeHex,
  normalizePubkey,
} from "./types.js";

export const TESTNET_RUSD_SCRIPT: Script = Object.freeze({
  code_hash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
  hash_type: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
});

export const TESTNET_RUSD_CELL_DEPS: readonly UdtDep[] = Object.freeze([
  {
    type_id: {
      code_hash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
      hash_type: "type",
      args: "0x97d30b723c0b2c66e9cb8d4d0df4ab5d7222cbb00d4a9a2055ce2e5d7f0d8b0f",
    },
  },
]);

export const TESTNET_RUSD_MOLECULE_HEX: HexString = encodeScriptMoleculeHex(TESTNET_RUSD_SCRIPT);

/**
 * Encodes a CKB Script into canonical lowercase Molecule bytes (0x-prefixed) via @ckb-ccc/core.
 */
export function encodeScriptMoleculeHex(script: Script): HexString {
  const validated = ScriptSchema.parse(script);
  const cccScript = ccc.Script.from({
    codeHash: validated.code_hash,
    hashType: validated.hash_type,
    args: validated.args,
  });
  return ccc.hexFrom(cccScript.toBytes()).toLowerCase() as HexString;
}

/**
 * Decodes Molecule-serialized CKB Script bytes into a canonical lowercase Script object.
 */
export function decodeScriptMoleculeHex(moleculeHex: string | Uint8Array): Script {
  const bytes = typeof moleculeHex === "string" ? ccc.bytesFrom(normalizeHex(moleculeHex)) : moleculeHex;
  const parsed = ccc.Script.fromBytes(bytes);
  return ScriptSchema.parse({
    code_hash: parsed.codeHash,
    hash_type: parsed.hashType,
    args: parsed.args,
  });
}

export function scriptsEqual(a: Script | null | undefined, b: Script | null | undefined): boolean {
  if (!a && !b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return encodeScriptMoleculeHex(a) === encodeScriptMoleculeHex(b);
}

export interface ExtractedInvoiceAttrs {
  payeePublicKey: Pubkey | null;
  udtScriptHex: HexString | null;
  udtScript: Script | null;
  expirySeconds: bigint | null;
  timestampMs: bigint;
  expiresAtMs: bigint | null;
  finalHtlcMinimumExpiryDeltaMs: bigint | null;
  description: string | null;
  fallbackAddr: string | null;
  hashAlgorithm: string | number | null;
  paymentSecret: HexString | null;
  features: string[] | HexString | null;
}

/**
 * Normalizes invoice attributes from either live fnn v0.11.0-rc2 (snake_case)
 * or fiber-js WASM bindings (PascalCase).
 */
export function extractInvoiceAttrs(invoice: CkbInvoice): ExtractedInvoiceAttrs {
  const timestampMs = decodeU64Hex(invoice.data.timestamp);
  let payeePublicKey: Pubkey | null = null;
  let udtScriptHex: HexString | null = null;
  let udtScript: Script | null = null;
  let expirySeconds: bigint | null = null;
  let finalHtlcMinimumExpiryDeltaMs: bigint | null = null;
  let description: string | null = null;
  let fallbackAddr: string | null = null;
  let hashAlgorithm: string | number | null = null;
  let paymentSecret: HexString | null = null;
  let features: string[] | HexString | null = null;

  for (const attr of invoice.data.attrs) {
    const rec = attr as Record<string, unknown>;
    if (typeof rec.payee_public_key === "string") {
      payeePublicKey = normalizePubkey(rec.payee_public_key);
    } else if (typeof rec.PayeePublicKey === "string") {
      payeePublicKey = normalizePubkey(rec.PayeePublicKey);
    } else if (typeof rec.udt_script === "string") {
      udtScriptHex = normalizeHex(rec.udt_script);
      udtScript = decodeScriptMoleculeHex(udtScriptHex);
    } else if (typeof rec.UdtScript === "string") {
      udtScriptHex = normalizeHex(rec.UdtScript);
      udtScript = decodeScriptMoleculeHex(udtScriptHex);
    } else if (typeof rec.expiry_time === "string") {
      expirySeconds = decodeU64Hex(rec.expiry_time);
    } else if (typeof rec.ExpiryTime === "string") {
      expirySeconds = decodeU64Hex(rec.ExpiryTime);
    } else if (typeof rec.final_htlc_minimum_expiry_delta === "string") {
      finalHtlcMinimumExpiryDeltaMs = decodeU64Hex(rec.final_htlc_minimum_expiry_delta);
    } else if (typeof rec.FinalHtlcMinimumExpiryDelta === "string") {
      finalHtlcMinimumExpiryDeltaMs = decodeU64Hex(rec.FinalHtlcMinimumExpiryDelta);
    } else if (typeof rec.description === "string") {
      description = rec.description;
    } else if (typeof rec.Description === "string") {
      description = rec.Description;
    } else if (typeof rec.fallback_addr === "string") {
      fallbackAddr = rec.fallback_addr;
    } else if (typeof rec.FallbackAddr === "string") {
      fallbackAddr = rec.FallbackAddr;
    } else if (typeof rec.hash_algorithm === "string" || typeof rec.hash_algorithm === "number") {
      hashAlgorithm = rec.hash_algorithm;
    } else if (typeof rec.HashAlgorithm === "string" || typeof rec.HashAlgorithm === "number") {
      hashAlgorithm = rec.HashAlgorithm;
    } else if (typeof rec.payment_secret === "string") {
      paymentSecret = normalizeHex(rec.payment_secret);
    } else if (typeof rec.PaymentSecret === "string") {
      paymentSecret = normalizeHex(rec.PaymentSecret);
    } else if (Array.isArray(rec.feature) || typeof rec.feature === "string") {
      features = rec.feature as string[] | HexString;
    } else if (Array.isArray(rec.Feature) || typeof rec.Feature === "string") {
      features = rec.Feature as string[] | HexString;
    }
  }

  return {
    payeePublicKey,
    udtScriptHex,
    udtScript,
    expirySeconds,
    timestampMs,
    expiresAtMs: expirySeconds !== null ? timestampMs + expirySeconds * 1000n : null,
    finalHtlcMinimumExpiryDeltaMs,
    description,
    fallbackAddr,
    hashAlgorithm,
    paymentSecret,
    features,
  };
}

export function extractUdtScriptHexFromInvoice(invoice: CkbInvoice): HexString | null {
  return extractInvoiceAttrs(invoice).udtScriptHex;
}

export interface AssetDefinition {
  symbol: string;
  name: string;
  decimals: number;
  minimumUnitName: string;
  typeScript: Script | null;
  moleculeHex: HexString | null;
  cellDeps: readonly UdtDep[];
}

export const DEFAULT_ASSETS: readonly AssetDefinition[] = Object.freeze([
  {
    symbol: "CKB",
    name: "Nervos CKB",
    decimals: 8,
    minimumUnitName: "shannons",
    typeScript: null,
    moleculeHex: null,
    cellDeps: [],
  },
  {
    symbol: "RUSD",
    name: "Stable++ RUSD (Testnet)",
    decimals: 8,
    minimumUnitName: "rusd_units",
    typeScript: TESTNET_RUSD_SCRIPT,
    moleculeHex: TESTNET_RUSD_MOLECULE_HEX,
    cellDeps: TESTNET_RUSD_CELL_DEPS,
  },
]);

export function buildXudtTypeScript(
  codeHash: HexString,
  ownerLockScript: Script,
  hashType: HashType = "data2",
): Script {
  const lockHash = ccc.Script.from({
    codeHash: ownerLockScript.code_hash,
    hashType: ownerLockScript.hash_type,
    args: ownerLockScript.args,
  }).hash();
  return ScriptSchema.parse({
    code_hash: codeHash,
    hash_type: hashType,
    args: lockHash.toLowerCase(),
  });
}

export function createRusdAssetDefinition(
  script: Script,
  cellDeps: readonly UdtDep[],
  name = "Stable++ RUSD",
): AssetDefinition {
  const parsed = ScriptSchema.parse(script);
  return {
    symbol: "RUSD",
    name,
    decimals: 8,
    minimumUnitName: "rusd_units",
    typeScript: parsed,
    moleculeHex: encodeScriptMoleculeHex(parsed),
    cellDeps,
  };
}

export class AssetRegistry {
  private readonly bySymbol = new Map<string, AssetDefinition>();
  private readonly byMolecule = new Map<string, AssetDefinition>();

  constructor(assets: readonly AssetDefinition[] = DEFAULT_ASSETS) {
    for (const raw of assets) {
      this.register(raw);
    }
  }

  register(raw: AssetDefinition): AssetDefinition {
    const symbol = raw.symbol.trim().toUpperCase();
    const typeScript = raw.typeScript ? ScriptSchema.parse(raw.typeScript) : null;
    const moleculeHex = typeScript ? encodeScriptMoleculeHex(typeScript) : null;
    const def: AssetDefinition = {
      ...raw,
      symbol,
      typeScript,
      moleculeHex,
    };
    this.bySymbol.set(symbol, def);
    this.byMolecule.set(moleculeHex ?? "NATIVE_CKB", def);
    return def;
  }

  get(symbol: string): AssetDefinition | undefined {
    return this.bySymbol.get(symbol.trim().toUpperCase());
  }

  require(symbol: string): AssetDefinition {
    const found = this.get(symbol);
    if (!found) {
      throw new Error(`Unsupported asset symbol: ${symbol}`);
    }
    return found;
  }

  list(): AssetDefinition[] {
    return Array.from(this.bySymbol.values());
  }

  resolveByScript(script: Script | null | undefined): AssetDefinition | undefined {
    const key = script ? encodeScriptMoleculeHex(script) : "NATIVE_CKB";
    return this.byMolecule.get(key);
  }

  resolveByMoleculeHex(moleculeHex: string | null | undefined): AssetDefinition | undefined {
    const key = moleculeHex ? normalizeHex(moleculeHex) : "NATIVE_CKB";
    return this.byMolecule.get(key);
  }

  formatUnits(symbol: string, amount: bigint): string {
    if (amount < 0n) {
      throw new RangeError("Asset amount cannot be negative");
    }
    const asset = this.require(symbol);
    const scale = 10n ** BigInt(asset.decimals);
    const whole = amount / scale;
    const frac = amount % scale;
    if (asset.decimals === 0) {
      return whole.toString();
    }
    const fracStr = frac.toString().padStart(asset.decimals, "0").replace(/0+$/, "");
    return fracStr.length > 0 ? `${whole.toString()}.${fracStr}` : whole.toString();
  }

  parseUnits(symbol: string, humanAmount: string): bigint {
    const asset = this.require(symbol);
    const trimmed = humanAmount.trim();
    if (!/^[0-9]+(\.[0-9]+)?$/.test(trimmed)) {
      throw new TypeError(`Invalid decimal amount string: ${humanAmount}`);
    }
    const [wholeStr, fracStr = ""] = trimmed.split(".");
    if (fracStr.length > asset.decimals) {
      throw new RangeError(
        `Amount ${humanAmount} exceeds ${asset.decimals} decimal places for ${asset.symbol}`,
      );
    }
    const paddedFrac = fracStr.padEnd(asset.decimals, "0");
    return BigInt(wholeStr) * 10n ** BigInt(asset.decimals) + BigInt(paddedFrac || "0");
  }
}
