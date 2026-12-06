import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeErrorResult } from 'viem'
import { NETWORKS } from '@config'
import { categoryId, categoryName } from './category'
import { erc20VaultAbi } from './generated/abis'
import { decodeVaultRevert } from './revert'
import { vaultUnits } from './types'
import {
  UnitError,
  assertWholeUnits,
  formatVaultAmount,
  parseVaultAmount,
  rpcValueScale,
  vaultDecimals,
  vaultUnitsToWeibar,
  weibarToVaultUnits,
} from './units'

const arc = NETWORKS['arc-testnet']
const hedera = NETWORKS['hedera-testnet']

describe('vault decimals come from config', () => {
  test('Arc uses the 6-decimal ERC-20 view, never the 18-decimal native view', () => {
    assert.equal(vaultDecimals(arc), arc.stablecoin.decimals)
    assert.equal(vaultDecimals(arc), 6)
  })
  test('Hedera counts tinybar (8 decimals): what a contract sees, not the 18-decimal RPC view', () => {
    assert.equal(vaultDecimals(hedera), hedera.nativeToken.sdkDecimals)
    assert.equal(vaultDecimals(hedera), 8)
  })
  test('the RPC value scale is derived from config', () => {
    assert.equal(rpcValueScale(arc), 1n)
    assert.equal(rpcValueScale(hedera), 10n ** BigInt(hedera.nativeToken.decimals - hedera.nativeToken.sdkDecimals))
    assert.equal(rpcValueScale(hedera), 10_000_000_000n)
    assert.equal(rpcValueScale(NETWORKS.local), 1n)
  })
})

describe('Arc amounts (6 decimals)', () => {
  test('parses and formats', () => {
    assert.equal(parseVaultAmount(arc, '1'), 1_000_000n)
    assert.equal(parseVaultAmount(arc, '0.000001'), 1n)
    assert.equal(parseVaultAmount(arc, ' 12.5 '), 12_500_000n)
    assert.equal(formatVaultAmount(arc, vaultUnits(12_500_000n)), '12.5')
  })
  test('refuses a seventh decimal instead of rounding', () => {
    assert.throws(() => parseVaultAmount(arc, '0.0000001'))
  })
  test('refuses negatives, empty, exponents and junk', () => {
    for (const bad of ['-1', '', '   ', '1e3', 'abc', '1,5', '0x10', '1.2.3']) {
      assert.throws(() => parseVaultAmount(arc, bad), Error, bad)
    }
  })
})

describe('Hedera amounts (tinybar in the contract, weibar over JSON-RPC)', () => {
  test('1 HBAR is 1e8 tinybar as a vault amount and 1e18 weibar as a transaction value', () => {
    const tinybar = parseVaultAmount(hedera, '1')
    assert.equal(tinybar, 10n ** 8n)
    assert.equal(vaultUnitsToWeibar(tinybar, rpcValueScale(hedera)), 10n ** 18n)
  })
  test('the smallest unit is 1 tinybar = 1e10 weibar', () => {
    const scale = rpcValueScale(hedera)
    assert.equal(vaultUnitsToWeibar(vaultUnits(1n), scale), 10_000_000_000n)
    assert.equal(weibarToVaultUnits(10_000_000_000n, scale), 1n)
  })
  test('refuses any weibar that would be lost', () => {
    const scale = rpcValueScale(hedera)
    for (const bad of [1n, 9_999_999_999n, 10_000_000_001n, 10n ** 18n + 1n]) {
      assert.throws(() => weibarToVaultUnits(bad, scale), UnitError, String(bad))
      assert.throws(() => assertWholeUnits(bad, scale), UnitError, String(bad))
    }
  })
  test('0 converts to 0', () => {
    assert.equal(weibarToVaultUnits(0n, rpcValueScale(hedera)), 0n)
  })
  test('round trips exactly for many tinybar values', () => {
    const scale = rpcValueScale(hedera)
    for (const t of [0n, 1n, 7n, 99_999_999n, 100_000_000n, 123_456_789_012n, 2n ** 62n]) {
      assert.equal(weibarToVaultUnits(vaultUnitsToWeibar(vaultUnits(t), scale), scale), t)
    }
  })
  test('parses "0.5" and formats it back', () => {
    const half = parseVaultAmount(hedera, '0.5')
    assert.equal(half, 5n * 10n ** 7n)
    assert.equal(formatVaultAmount(hedera, half), '0.5')
  })
  test('a ninth decimal is rejected at parse time, so a fraction of a tinybar cannot exist', () => {
    assert.equal(parseVaultAmount(hedera, '0.00000001'), 1n)
    assert.throws(() => parseVaultAmount(hedera, '0.000000001'))
  })
})

describe('Arc needs no conversion', () => {
  test('a scale of 1 accepts every amount', () => {
    for (const a of [0n, 1n, 999_999n, 10n ** 12n]) assertWholeUnits(a, rpcValueScale(arc))
    assert.equal(vaultUnitsToWeibar(vaultUnits(5n), 1n), 5n)
  })
})

describe('guards', () => {
  test('negative vault units are refused', () => {
    assert.throws(() => vaultUnits(-1n), RangeError)
  })
  test('a scale below 1 is refused', () => {
    assert.throws(() => weibarToVaultUnits(1n, 0n), UnitError)
  })
})

describe('categories', () => {
  test('ids are padded UTF-8 and round-trip', () => {
    const id = categoryId('api-calls')
    assert.equal(id.length, 66)
    assert.equal(categoryName(id), 'api-calls')
  })
  test('rejects empty, too long and null-byte names', () => {
    assert.throws(() => categoryId(''), RangeError)
    assert.throws(() => categoryId('x'.repeat(33)), RangeError)
    assert.throws(() => categoryId('a\u0000b'), RangeError)
  })
  test('32 bytes exactly is allowed and the zero id has no name', () => {
    assert.equal(categoryName(categoryId('y'.repeat(32))), 'y'.repeat(32))
    assert.equal(categoryName(('0x' + '00'.repeat(32)) as `0x${string}`), null)
  })
})

describe('revert decoding', () => {
  test('names a vault custom error from raw data', () => {
    const data = encodeErrorResult({ abi: erc20VaultAbi, errorName: 'HourlyCapExceeded' })
    assert.equal(decodeVaultRevert(data).name, 'HourlyCapExceeded')
  })
  test('unknown data gives no name', () => {
    assert.equal(decodeVaultRevert('0xdeadbeef').name, null)
  })
})
