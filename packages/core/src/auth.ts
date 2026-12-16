import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { ccc } from '@ckb-ccc/core';
import {
  clearMerchantsWalletByOwner,
  createMerchant,
  createPaymentLink,
  createSession,
  createUser,
  deleteSessionByTokenHash,
  findMerchantByStoreKeyHash,
  getAssetBySymbol,
  getMerchantById,
  getSessionByTokenHash,
  getUserByEmail,
  getUserById,
  getUserByWalletAddress,
  isUniqueViolation,
  listMerchantsByOwner,
  listPaymentLinksByMerchant,
  setMerchantsWalletByOwner,
  setMerchantStoreKey,
  slugSchema,
  updateUserWallet,
  withTransaction,
  type MerchantRecord,
  type PaymentLinkRecord,
  type Pool,
  type SessionRecord,
  type UserRecord,
  type UserRole,
  type WalletType,
} from '@fiberpay/db';
import type { CkbL1PayoutClient } from '@fiberpay/fiber-client';
import { z } from 'zod';
import {
  AuthError,
  ConflictError,
  IdempotencyConflictError,
  MerchantNotFoundError,
  PaymentLinkNotFoundError,
  ValidationError,
} from './errors.js';

export { AuthError, ConflictError, IdempotencyConflictError, PaymentLinkNotFoundError };

const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const emailSchema = z.string().trim().email('Valid email address is required');
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export interface PublicUser {
  id: string;
  email: string | null;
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
    email: user.email,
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

export function hashPassword(password: string): string {
  if (typeof password !== 'string' || password.length < 8) {
    throw new ValidationError('Password must be at least 8 characters');
  }
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (salt.length === 0 || expected.length === 0) {
    return false;
  }
  const actual = scryptSync(password, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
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

export interface AuthServiceConfig {
  pool: Pool;
  ckbPayoutClient: CkbL1PayoutClient;
  sessionTtlSeconds?: number;
}

export interface SignupWithEmailInput {
  email: string;
  password: string;
  role?: UserRole;
  displayName?: string | null;
  shopName?: string | null;
  category?: string | null;
}

export interface SignupResult {
  token: string;
  user: PublicUser;
  merchant: MerchantRecord | null;
  storeQrLink: PaymentLinkRecord | null;
}

export interface LoginWithEmailInput {
  email: string;
  password: string;
}

export interface LoginResult {
  token: string;
  user: PublicUser;
  merchants: MerchantRecord[];
}

export interface AuthenticatedSession {
  user: PublicUser;
  merchants: MerchantRecord[];
  session: SessionRecord;
}

export interface ConnectWalletInput {
  walletAddress?: string | null;
  evmAddress?: string | null;
  walletProvider?: string | null;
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

  constructor(config: AuthServiceConfig) {
    this.pool = config.pool;
    this.ckbPayoutClient = config.ckbPayoutClient;
    this.sessionTtlSeconds = config.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  }

  async signupWithEmail(input: SignupWithEmailInput): Promise<SignupResult> {
    const email = emailSchema.parse(input.email).toLowerCase();
    const role: UserRole = input.role ?? 'BOTH';
    const passwordHash = hashPassword(input.password);
    const trimmedShopName = input.shopName?.trim() || null;

    if (role === 'MERCHANT' && !trimmedShopName) {
      throw new ValidationError('Shop name is required for business owner signup');
    }

    const existing = await getUserByEmail(this.pool, email);
    if (existing) {
      throw new ConflictError(`An account with email ${email} already exists`);
    }

    const token = `fp_sess_${randomBytes(32).toString('hex')}`;
    const expiresAt = new Date(Date.now() + this.sessionTtlSeconds * 1000);

    return withTransaction(this.pool, async (tx) => {
      const user = await createUser(tx, {
        email,
        passwordHash,
        role,
        displayName: input.displayName?.trim() || trimmedShopName || email.split('@')[0],
        walletAddress: null,
        walletPubkey: null,
        walletType: null,
        evmAddress: null,
        walletProvider: null,
        walletConnected: false,
      });

      let merchant: MerchantRecord | null = null;
      let storeQrLink: PaymentLinkRecord | null = null;

      if (trimmedShopName && role !== 'CUSTOMER') {
        const storeSlug = buildStoreSlug(trimmedShopName);
        merchant = await createMerchant(tx, {
          slug: storeSlug,
          businessName: trimmedShopName,
          category: input.category?.trim() || 'General Retail',
          ownerUserId: user.id,
          walletAddress: null,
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
      }

      await createSession(tx, {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt,
      });

      return {
        token,
        user: toPublicUser(user),
        merchant,
        storeQrLink,
      };
    });
  }

  async loginWithEmail(input: LoginWithEmailInput): Promise<LoginResult> {
    const email = emailSchema.parse(input.email).toLowerCase();
    const user = await getUserByEmail(this.pool, email);
    if (!user || !user.passwordHash || !verifyPassword(input.password, user.passwordHash)) {
      throw new AuthError('Invalid email or password');
    }

    const token = `fp_sess_${randomBytes(32).toString('hex')}`;
    const expiresAt = new Date(Date.now() + this.sessionTtlSeconds * 1000);

    await createSession(this.pool, {
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt,
    });

    const merchants = await listMerchantsByOwner(this.pool, user.id);
    return {
      token,
      user: toPublicUser(user),
      merchants,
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

  private async resolveExternalWallet(input: ConnectWalletInput): Promise<{
    ckbAddress: string;
    walletType: WalletType;
    evmAddress: string | null;
    walletProvider: string;
  }> {
    const rawEvm = input.evmAddress?.trim();
    const rawCkb = input.walletAddress?.trim();
    const customProvider = input.walletProvider?.trim() || null;

    if (rawEvm) {
      if (input.signature?.trim() || input.message?.trim()) {
        verifyEvmWalletOwnership({
          evmAddress: rawEvm,
          message: input.message ?? '',
          signature: input.signature ?? '',
        });
      }
      const derived = await deriveOmniLockFromEvmAddress(this.ckbPayoutClient, rawEvm);
      return {
        ckbAddress: derived.ckbAddress,
        walletType: 'EVM_OMNILOCK',
        evmAddress: derived.evmAddress,
        walletProvider: customProvider ?? 'metamask',
      };
    }

    if (rawCkb) {
      const check = await this.ckbPayoutClient.validateAddress(rawCkb);
      if (!check.valid) {
        throw new ValidationError(`Invalid CKB wallet address: ${check.error}`);
      }
      return {
        ckbAddress: check.address,
        walletType: 'CKB_NATIVE',
        evmAddress: null,
        walletProvider: customProvider ?? 'ckb_address',
      };
    }

    throw new ValidationError(
      'Connect MetaMask / an EVM wallet or provide a valid CKB wallet address',
    );
  }

  async signInWithWallet(input: WalletLoginInput): Promise<WalletLoginResult> {
    const resolved = await this.resolveExternalWallet(input);
    const trimmedShopName = input.shopName?.trim() || null;
    const token = `fp_sess_${randomBytes(32).toString('hex')}`;
    const expiresAt = new Date(Date.now() + this.sessionTtlSeconds * 1000);

    return withTransaction(this.pool, async (tx) => {
      let user = await getUserByWalletAddress(tx, resolved.ckbAddress);
      const isNewUser = !user;

      if (!user) {
        user = await createUser(tx, {
          email: null,
          passwordHash: null,
          role: input.role ?? 'BOTH',
          displayName: input.displayName?.trim() || trimmedShopName || `${resolved.walletProvider} User`,
          walletAddress: resolved.ckbAddress,
          walletPubkey: null,
          walletType: resolved.walletType,
          evmAddress: resolved.evmAddress,
          walletProvider: resolved.walletProvider,
          walletConnected: true,
        });
      } else {
        user = (await updateUserWallet(tx, user.id, {
          walletAddress: resolved.ckbAddress,
          walletPubkey: null,
          walletType: resolved.walletType,
          evmAddress: resolved.evmAddress,
          walletProvider: resolved.walletProvider,
          walletConnected: true,
        }))!;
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

    const resolved = await this.resolveExternalWallet(input);

    try {
      return await withTransaction(this.pool, async (tx) => {
        const updatedUser = await updateUserWallet(tx, existing.id, {
          walletAddress: resolved.ckbAddress,
          walletPubkey: null,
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
        walletAddress: null,
        walletPubkey: null,
        walletType: null,
        evmAddress: null,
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
