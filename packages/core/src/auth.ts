import { createHash, randomBytes } from 'node:crypto';
import { ccc } from '@ckb-ccc/core';
import {
  clearMerchantsWalletByOwner,
  consumeAuthChallenge,
  createAuthChallenge,
  createMerchant,
  createPaymentLink,
  createSession,
  createUser,
  deleteSessionByTokenHash,
  findMerchantByStoreKeyHash,
  getAssetBySymbol,
  getMerchantById,
  getSessionByTokenHash,
  getUserById,
  getUserByWalletAddress,
  isUniqueViolation,
  listMerchantsByOwner,
  listPaymentLinksByMerchant,
  purgeExpiredAuthChallenges,
  setMerchantsWalletByOwner,
  setMerchantStoreKey,
  slugSchema,
  updateUserWallet,
  withTransaction,
  type MerchantRecord,
  type PaymentLinkRecord,
  type Pool,
  type QueryExecutor,
  type SessionRecord,
  type UserRecord,
  type UserRole,
  type WalletType,
} from '@fiberpay/db';
import type { CkbL1PayoutClient } from '@fiberpay/fiber-client';
import {
  AuthError,
  ConflictError,
  ForbiddenError,
  IdempotencyConflictError,
  MerchantNotFoundError,
  PaymentLinkNotFoundError,
  ValidationError,
} from './errors.js';

export { AuthError, ConflictError, ForbiddenError, IdempotencyConflictError, PaymentLinkNotFoundError };

const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_CHALLENGE_TTL_SECONDS = 5 * 60;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const CKB_COMPRESSED_PUBKEY_RE = /^0x0[23][0-9a-fA-F]{64}$/;

export interface PublicUser {
  id: string;
  role: UserRole;
  displayName: string | null;
  walletAddress: string | null;
  walletPubkey: string | null;
  walletType: WalletType | null;
  evmAddress: string | null;
  walletProvider: string | null;
  walletConnected: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    role: user.role,
    displayName: user.displayName,
    walletAddress: user.walletAddress,
    walletPubkey: user.walletPubkey,
    walletType: user.walletType,
    evmAddress: user.evmAddress,
    walletProvider: user.walletProvider,
    walletConnected: user.walletConnected,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function buildStoreSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  const prefix = base && /^[a-z0-9]/.test(base) ? base : 'store';
  const candidate = `${prefix}-${randomBytes(3).toString('hex')}`;
  return slugSchema.parse(candidate);
}

export async function deriveOmniLockFromEvmAddress(
  ckbPayoutClient: CkbL1PayoutClient,
  evmAddress: string,
): Promise<{ evmAddress: string; ckbAddress: string }> {
  const clean = evmAddress.trim();
  if (!EVM_ADDRESS_RE.test(clean)) {
    throw new ValidationError('Invalid EVM address (expected 0x-prefixed 40 hex characters)');
  }
  const normalized = clean.toLowerCase();
  const client = await ckbPayoutClient.getActiveClient();
  const signer = new ccc.SignerEvmAddressReadonly(client, normalized);
  const ckbAddress = await signer.getRecommendedAddress();
  return {
    evmAddress: normalized,
    ckbAddress,
  };
}

export function verifyEvmWalletOwnership(input: {
  evmAddress: string;
  message: string;
  signature: string;
}): void {
  const cleanAddr = input.evmAddress.trim();
  if (!EVM_ADDRESS_RE.test(cleanAddr)) {
    throw new ValidationError('Invalid EVM address');
  }
  if (!input.message || !input.signature) {
    throw new AuthError('Signed message and signature are required for verification');
  }
  let valid = false;
  try {
    valid = ccc.verifyMessageEvmPersonal(input.message, input.signature, cleanAddr);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AuthError('EVM wallet signature verification failed');
  }
}

export async function deriveCkbSecp256k1AddressFromPubkey(
  ckbPayoutClient: CkbL1PayoutClient,
  walletPubkey: string,
): Promise<{ walletPubkey: string; ckbAddress: string }> {
  const clean = walletPubkey.trim().toLowerCase();
  if (!CKB_COMPRESSED_PUBKEY_RE.test(clean)) {
    throw new ValidationError(
      'Invalid CKB compressed secp256k1 public key (expected 0x02/0x03 + 64 hex characters)',
    );
  }
  const client = await ckbPayoutClient.getActiveClient();
  const signer = new ccc.SignerCkbPublicKey(client, clean);
  const ckbAddress = await signer.getRecommendedAddress();
  return {
    walletPubkey: clean,
    ckbAddress,
  };
}

export function verifyCkbWalletOwnership(input: {
  walletPubkey: string;
  message: string;
  signature: string;
}): void {
  const cleanPubkey = input.walletPubkey.trim().toLowerCase();
  if (!CKB_COMPRESSED_PUBKEY_RE.test(cleanPubkey)) {
    throw new ValidationError('Invalid CKB secp256k1 public key');
  }
  if (!input.message || !input.signature) {
    throw new AuthError('Signed challenge message and signature are required for CKB verification');
  }
  let valid = false;
  try {
    valid = ccc.verifyMessageCkbSecp256k1(input.message, input.signature, cleanPubkey);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AuthError('CKB wallet signature verification failed');
  }
}

export interface AuthServiceConfig {
  pool: Pool;
  ckbPayoutClient: CkbL1PayoutClient;
  sessionTtlSeconds?: number;
  challengeTtlSeconds?: number;
}

export interface AuthenticatedSession {
  user: PublicUser;
  merchants: MerchantRecord[];
  session: SessionRecord;
}

export interface WalletChallengeInput {
  evmAddress?: string | null;
  walletPubkey?: string | null;
  walletAddress?: string | null;
  origin?: string | null;
}

export interface WalletChallengeResult {
  nonce: string;
  message: string;
  walletType: WalletType;
  evmAddress: string | null;
  walletPubkey: string | null;
  ckbAddress: string;
  expiresAt: Date;
}

export interface ConnectWalletInput {
  walletAddress?: string | null;
  walletPubkey?: string | null;
  evmAddress?: string | null;
  walletProvider?: string | null;
  nonce?: string | null;
  message?: string | null;
  signature?: string | null;
}

export interface WalletLoginInput extends ConnectWalletInput {
  role?: UserRole;
  displayName?: string | null;
  shopName?: string | null;
  category?: string | null;
}

export interface WalletLoginResult {
  token: string;
  user: PublicUser;
  merchants: MerchantRecord[];
  merchant: MerchantRecord | null;
  storeQrLink: PaymentLinkRecord | null;
  isNewUser: boolean;
}

export interface IssueStoreKeyResult {
  storeKey: string;
  prefix: string;
  merchant: MerchantRecord;
}

export class AuthService {
  private readonly pool: Pool;
  private readonly ckbPayoutClient: CkbL1PayoutClient;
  private readonly sessionTtlSeconds: number;
  private readonly challengeTtlSeconds: number;

  constructor(config: AuthServiceConfig) {
    this.pool = config.pool;
    this.ckbPayoutClient = config.ckbPayoutClient;
    this.sessionTtlSeconds = config.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
    this.challengeTtlSeconds = config.challengeTtlSeconds ?? DEFAULT_CHALLENGE_TTL_SECONDS;
  }

  async createWalletChallenge(input: WalletChallengeInput): Promise<WalletChallengeResult> {
    const rawEvm = input.evmAddress?.trim();
    const rawPubkey = input.walletPubkey?.trim();
    const rawCkb = input.walletAddress?.trim();
    const origin = input.origin?.trim() || 'FiberPay';

    let walletType: WalletType;
    let challengeWalletAddress: string;
    let evmAddress: string | null = null;
    let walletPubkey: string | null = null;
    let ckbAddress: string;

    if (rawEvm) {
      const derived = await deriveOmniLockFromEvmAddress(this.ckbPayoutClient, rawEvm);
      walletType = 'EVM_OMNILOCK';
      evmAddress = derived.evmAddress;
      ckbAddress = derived.ckbAddress;
      challengeWalletAddress = derived.evmAddress;
    } else if (rawPubkey) {
      const derived = await deriveCkbSecp256k1AddressFromPubkey(this.ckbPayoutClient, rawPubkey);
      if (rawCkb && rawCkb !== derived.ckbAddress) {
        throw new ValidationError('walletAddress does not match the provided CKB public key');
      }
      walletType = 'CKB_NATIVE';
      walletPubkey = derived.walletPubkey;
      ckbAddress = derived.ckbAddress;
      challengeWalletAddress = derived.ckbAddress;
    } else {
      throw new ValidationError(
        'Connect MetaMask / an EVM wallet or a signing CKB wallet (raw unverified CKB addresses cannot sign in)',
      );
    }

    const nonce = randomBytes(24).toString('hex');
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + this.challengeTtlSeconds * 1000);
    const message = [
      'FiberPay Wallet Sign-In',
      `Origin: ${origin}`,
      `Wallet: ${evmAddress ?? ckbAddress}`,
      `CKB Address: ${ckbAddress}`,
      `Nonce: ${nonce}`,
      `Issued At: ${issuedAt.toISOString()}`,
      `Expires At: ${expiresAt.toISOString()}`,
    ].join('\n');

    await createAuthChallenge(this.pool, {
      nonce,
      walletAddress: challengeWalletAddress,
      walletType,
      message,
      origin,
      expiresAt,
    });
    void purgeExpiredAuthChallenges(this.pool).catch(() => {});

    return {
      nonce,
      message,
      walletType,
      evmAddress,
      walletPubkey,
      ckbAddress,
      expiresAt,
    };
  }

  async logout(rawToken: string): Promise<boolean> {
    const clean = rawToken.trim();
    if (!clean) {
      return false;
    }
    return deleteSessionByTokenHash(this.pool, hashToken(clean));
  }

  async authenticateSession(rawToken: string): Promise<AuthenticatedSession> {
    const clean = rawToken.trim();
    if (!clean) {
      throw new AuthError('Authentication token required');
    }
    const session = await getSessionByTokenHash(this.pool, hashToken(clean));
    if (!session) {
      throw new AuthError('Invalid or expired session');
    }
    const user = await getUserById(this.pool, session.userId);
    if (!user) {
      throw new AuthError('Account no longer exists');
    }
    const merchants = await listMerchantsByOwner(this.pool, user.id);
    return {
      user: toPublicUser(user),
      merchants,
      session,
    };
  }

  private async verifyAndConsumeWalletOwnership(
    tx: QueryExecutor,
    input: ConnectWalletInput,
  ): Promise<{
    ckbAddress: string;
    walletType: WalletType;
    evmAddress: string | null;
    walletPubkey: string | null;
    walletProvider: string;
  }> {
    const rawEvm = input.evmAddress?.trim();
    const rawPubkey = input.walletPubkey?.trim();
    const rawCkb = input.walletAddress?.trim();
    const nonce = input.nonce?.trim();
    const signature = input.signature?.trim();
    const customProvider = input.walletProvider?.trim() || null;

    if (!nonce || !signature) {
      throw new AuthError(
        'Wallet signature proof is required. Request a challenge from /api/auth/challenge and sign it with your wallet.',
      );
    }

    if (rawEvm) {
      const derived = await deriveOmniLockFromEvmAddress(this.ckbPayoutClient, rawEvm);
      const challenge = await consumeAuthChallenge(tx, {
        nonce,
        walletAddress: derived.evmAddress,
        walletType: 'EVM_OMNILOCK',
      });
      if (!challenge) {
        throw new AuthError('Wallet sign-in challenge is invalid, expired, or already used');
      }
      verifyEvmWalletOwnership({
        evmAddress: derived.evmAddress,
        message: challenge.message,
        signature,
      });
      return {
        ckbAddress: derived.ckbAddress,
        walletType: 'EVM_OMNILOCK',
        evmAddress: derived.evmAddress,
        walletPubkey: null,
        walletProvider: customProvider ?? 'metamask',
      };
    }

    if (rawPubkey) {
      const derived = await deriveCkbSecp256k1AddressFromPubkey(this.ckbPayoutClient, rawPubkey);
      if (rawCkb && rawCkb !== derived.ckbAddress) {
        throw new AuthError('Provided CKB address does not match signing public key');
      }
      const challenge = await consumeAuthChallenge(tx, {
        nonce,
        walletAddress: derived.ckbAddress,
        walletType: 'CKB_NATIVE',
      });
      if (!challenge) {
        throw new AuthError('Wallet sign-in challenge is invalid, expired, or already used');
      }
      verifyCkbWalletOwnership({
        walletPubkey: derived.walletPubkey,
        message: challenge.message,
        signature,
      });
      return {
        ckbAddress: derived.ckbAddress,
        walletType: 'CKB_NATIVE',
        evmAddress: null,
        walletPubkey: derived.walletPubkey,
        walletProvider: customProvider ?? 'ckb_wallet',
      };
    }

    throw new AuthError(
      'Unverified raw wallet addresses cannot sign in. Connect MetaMask / an EVM wallet or a signing CKB wallet.',
    );
  }

  async signInWithWallet(input: WalletLoginInput): Promise<WalletLoginResult> {
    const trimmedShopName = input.shopName?.trim() || null;
    const token = `fp_sess_${randomBytes(32).toString('hex')}`;
    const expiresAt = new Date(Date.now() + this.sessionTtlSeconds * 1000);

    return withTransaction(this.pool, async (tx) => {
      const resolved = await this.verifyAndConsumeWalletOwnership(tx, input);
      let user = await getUserByWalletAddress(tx, resolved.ckbAddress);
      const isNewUser = !user;

      if (!user) {
        user = await createUser(tx, {
          role: input.role ?? 'BOTH',
          displayName: input.displayName?.trim() || trimmedShopName || `${resolved.walletProvider} User`,
          walletAddress: resolved.ckbAddress,
          walletPubkey: resolved.walletPubkey,
          walletType: resolved.walletType,
          evmAddress: resolved.evmAddress,
          walletProvider: resolved.walletProvider,
          walletConnected: true,
        });
      } else {
        user = (await updateUserWallet(tx, user.id, {
          walletAddress: resolved.ckbAddress,
          walletPubkey: resolved.walletPubkey,
          walletType: resolved.walletType,
          evmAddress: resolved.evmAddress,
          walletProvider: resolved.walletProvider,
          walletConnected: true,
        }))!;
        await setMerchantsWalletByOwner(tx, user.id, resolved.ckbAddress);
      }

      let merchants = await listMerchantsByOwner(tx, user.id);
      let merchant: MerchantRecord | null = merchants[0] ?? null;
      let storeQrLink: PaymentLinkRecord | null = null;

      if (trimmedShopName && !merchants.some((m) => m.businessName.toLowerCase() === trimmedShopName.toLowerCase())) {
        const storeSlug = buildStoreSlug(trimmedShopName);
        merchant = await createMerchant(tx, {
          slug: storeSlug,
          businessName: trimmedShopName,
          category: input.category?.trim() || 'General Retail',
          ownerUserId: user.id,
          walletAddress: resolved.ckbAddress,
        });

        const rusd = await getAssetBySymbol(tx, 'RUSD');
        const defaultAsset = rusd?.enabled ? 'RUSD' : 'CKB';
        storeQrLink = await createPaymentLink(tx, {
          merchantId: merchant.id,
          slug: storeSlug,
          title: `${merchant.businessName} Store QR`,
          description: 'Scan and enter the total for your purchase',
          amountNgnKobo: null,
          assetSymbol: defaultAsset,
          defaultRail: 'FIBER',
          active: true,
        });
        merchants = [merchant, ...merchants];
      } else if (merchant) {
        const links = await listPaymentLinksByMerchant(tx, merchant.id, { limit: 50 });
        storeQrLink =
          links.find((l) => l.amountNgnKobo === null && l.slug === merchant!.slug) ??
          links.find((l) => l.amountNgnKobo === null && l.active) ??
          null;
      }

      await createSession(tx, {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt,
      });

      return {
        token,
        user: toPublicUser(user),
        merchants,
        merchant,
        storeQrLink,
        isNewUser,
      };
    });
  }

  async connectWallet(
    userId: string,
    input: ConnectWalletInput = {},
  ): Promise<{ user: PublicUser; merchants: MerchantRecord[] }> {
    const existing = await getUserById(this.pool, userId);
    if (!existing) {
      throw new AuthError('User account not found');
    }

    try {
      return await withTransaction(this.pool, async (tx) => {
        const resolved = await this.verifyAndConsumeWalletOwnership(tx, input);
        const updatedUser = await updateUserWallet(tx, existing.id, {
          walletAddress: resolved.ckbAddress,
          walletPubkey: resolved.walletPubkey,
          walletType: resolved.walletType,
          evmAddress: resolved.evmAddress,
          walletProvider: resolved.walletProvider,
          walletConnected: true,
        });
        const merchants = await setMerchantsWalletByOwner(tx, existing.id, resolved.ckbAddress);
        return {
          user: toPublicUser(updatedUser!),
          merchants,
        };
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError('This wallet address is already connected to another FiberPay account');
      }
      throw err;
    }
  }

  async disconnectWallet(
    userId: string,
  ): Promise<{ user: PublicUser; merchants: MerchantRecord[] }> {
    const existing = await getUserById(this.pool, userId);
    if (!existing) {
      throw new AuthError('User account not found');
    }

    return withTransaction(this.pool, async (tx) => {
      const updatedUser = await updateUserWallet(tx, existing.id, {
        walletProvider: null,
        walletConnected: false,
      });
      const merchants = await clearMerchantsWalletByOwner(tx, existing.id);
      return {
        user: toPublicUser(updatedUser!),
        merchants,
      };
    });
  }

  async issueStoreKey(merchantId: string): Promise<IssueStoreKeyResult> {
    const existing = await getMerchantById(this.pool, merchantId);
    if (!existing) {
      throw new MerchantNotFoundError(merchantId);
    }

    const netPrefix =
      this.ckbPayoutClient.network === 'mainnet'
        ? 'live'
        : this.ckbPayoutClient.network === 'testnet'
          ? 'test'
          : 'dev';
    const storeKey = `fp_${netPrefix}_${randomBytes(24).toString('hex')}`;
    const prefix = storeKey.slice(0, 14);
    const updated = await setMerchantStoreKey(this.pool, merchantId, {
      storeKeyPrefix: prefix,
      storeKeyHash: hashToken(storeKey),
    });

    return {
      storeKey,
      prefix,
      merchant: updated!,
    };
  }

  async authenticateStoreKey(rawKey: string): Promise<MerchantRecord> {
    const clean = rawKey.trim();
    if (!clean || !clean.startsWith('fp_')) {
      throw new AuthError('Invalid Store API key');
    }
    const merchant = await findMerchantByStoreKeyHash(this.pool, hashToken(clean));
    if (!merchant) {
      throw new AuthError('Invalid Store API key');
    }
    return merchant;
  }
}
