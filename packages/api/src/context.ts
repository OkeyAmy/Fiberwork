import {
  AuthService,
  CrossChainSwapHub,
  LedgerService,
  loadFxRatesConfig,
  MerchantService,
  OrderService,
  PaymentLinkService,
  StrictOrderVerifier,
  WithdrawalService,
  type FxRatesConfig,
  type LndRestClient,
  type OffRampAdapter,
} from '@fiberpay/core';
import { listAssets, type AssetRecord, type Pool } from '@fiberpay/db';
import {
  CkbL1PayoutClient,
  encodeScriptMoleculeHex,
  FiberRpcClient,
  ScriptSchema,
  type HexString,
  type UdtDep,
} from '@fiberpay/fiber-client';
import type { ApiConfig } from './config.js';
import type { OrderBackgroundPoller, OrderEventBus } from './sse.js';

export interface AppContext {
  config: ApiConfig;
  pool: Pool;
  fiberHub: FiberRpcClient;
  fiberPayer?: FiberRpcClient;
  lndHub?: LndRestClient;
  lndCustomer?: LndRestClient;
  ckbPayoutClient: CkbL1PayoutClient;
  offRampGateway: OffRampAdapter;
  swapHub?: CrossChainSwapHub;
  verifier: StrictOrderVerifier;
  authService: AuthService;
  merchantService: MerchantService;
  orderService: OrderService;
  paymentLinkService: PaymentLinkService;
  ledgerService: LedgerService;
  withdrawalService: WithdrawalService;
  eventBus: OrderEventBus;
  poller: OrderBackgroundPoller;
  rates: FxRatesConfig;
  syncAssetsFromDb: () => Promise<AssetRecord[]>;
  isOriginAllowed: (origin: string | undefined) => boolean;
}

export function registerAssetInRegistry(client: CkbL1PayoutClient, asset: AssetRecord): void {
  if (!asset.typeScript) {
    return;
  }
  const typeScript = ScriptSchema.parse(asset.typeScript);
  const moleculeHex = asset.typeScriptMoleculeHex
    ? (asset.typeScriptMoleculeHex.toLowerCase() as HexString)
    : encodeScriptMoleculeHex(typeScript);

  client.assetRegistry.register({
    symbol: asset.symbol,
    name: asset.name,
    decimals: asset.decimals,
    minimumUnitName: `${asset.symbol.toLowerCase()}_units`,
    typeScript,
    moleculeHex,
    cellDeps: (asset.cellDeps ?? []) as UdtDep[],
  });
}

export async function syncAssetRegistryFromDb(
  pool: Pool,
  ckbPayoutClient: CkbL1PayoutClient,
): Promise<AssetRecord[]> {
  const assets = await listAssets(pool);
  for (const asset of assets) {
    registerAssetInRegistry(ckbPayoutClient, asset);
  }
  return assets;
}

export function resolveFxRatesFromConfig(): FxRatesConfig {
  return loadFxRatesConfig();
}
