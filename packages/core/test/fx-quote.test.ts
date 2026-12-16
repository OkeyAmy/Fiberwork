import { describe, expect, it } from 'vitest';
import {
  convertAssetToNgnKobo,
  getAssetUsdMicro,
  isAssetQuotable,
  loadFxRatesConfig,
  quoteOrder,
} from '../src/fx-quote.js';

describe('FX quote multi-asset Fiber UDT support (CKB, RUSD, USDI, USDT, custom UDT)', () => {
  it('quotes USDI, USDT, USDC at USD stablecoin peg by default and supports custom ASSET_USD_MICRO_JSON rates', () => {
    const rates = loadFxRatesConfig({
      NGN_PER_USD: '1600',
      ASSET_USD_MICRO_JSON: JSON.stringify({ WBTC: '95000000000' }),
    });

    expect(isAssetQuotable('CKB', rates)).toBe(true);
    expect(isAssetQuotable('RUSD', rates)).toBe(true);
    expect(isAssetQuotable('USDI', rates)).toBe(true);
    expect(isAssetQuotable('USDT', rates)).toBe(true);
    expect(isAssetQuotable('USDC', rates)).toBe(true);
    expect(isAssetQuotable('WBTC', rates)).toBe(true);
    expect(isAssetQuotable('UNKNOWN_UDT', rates)).toBe(false);

    // ₦1,600.00 -> 1.00 USDI (6 decimals = 1_000_000 base units)
    const usdiQuote = quoteOrder({
      amountNgnKobo: 160_000n,
      assetSymbol: 'USDI',
      rail: 'FIBER',
      channel: 'QR',
      decimals: 6,
      rates,
    });
    expect(usdiQuote.expectedAmountAsset).toBe(1_000_000n);
    expect(usdiQuote.swapFeeAsset).toBe(0n);
    expect(convertAssetToNgnKobo('USDI', 1_000_000n, rates, 6)).toBe(160_000n);

    // Custom WBTC rate ($95,000)
    expect(getAssetUsdMicro('WBTC', rates)).toBe(95_000_000_000n);
    expect(() => getAssetUsdMicro('UNKNOWN_UDT', rates)).toThrow(/Unsupported asset symbol/);
  });
});
