export class MerchantNotFoundError extends Error {
  readonly merchantId: string;

  constructor(merchantId: string) {
    super(`Merchant not found: ${merchantId}`);
    this.name = 'MerchantNotFoundError';
    this.merchantId = merchantId;
  }
}

export class UnsupportedAssetError extends Error {
  readonly assetSymbol: string;

  constructor(assetSymbol: string, reason = 'Asset is not supported or disabled') {
    super(`${reason}: ${assetSymbol}`);
    this.name = 'UnsupportedAssetError';
    this.assetSymbol = assetSymbol;
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class OrderStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderStateError';
  }
}

export class InsufficientBalanceError extends Error {
  readonly merchantId: string;
  readonly assetSymbol: string;
  readonly availableBalance: bigint;
  readonly requestedAmount: bigint;

  constructor(
    merchantId: string,
    assetSymbol: string,
    availableBalance: bigint,
    requestedAmount: bigint,
  ) {
    super(
      `Insufficient ${assetSymbol} balance for merchant ${merchantId}: available=${availableBalance.toString(10)}, requested=${requestedAmount.toString(10)}`,
    );
    this.name = 'InsufficientBalanceError';
    this.merchantId = merchantId;
    this.assetSymbol = assetSymbol;
    this.availableBalance = availableBalance;
    this.requestedAmount = requestedAmount;
  }
}

export class AuthError extends Error {
  constructor(message = 'Authentication failed') {
    super(message);
    this.name = 'AuthError';
  }
}

export class ForbiddenError extends Error {
  constructor(message = 'You do not have permission to access this resource') {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class PaymentLinkNotFoundError extends Error {
  readonly slug: string;

  constructor(slug: string) {
    super(`Payment link not found: ${slug}`);
    this.name = 'PaymentLinkNotFoundError';
    this.slug = slug;
  }
}

export class IdempotencyConflictError extends Error {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string, message?: string) {
    super(
      message ??
        `Idempotency key '${idempotencyKey}' was already used with different checkout parameters`,
    );
    this.name = 'IdempotencyConflictError';
    this.idempotencyKey = idempotencyKey;
  }
}
