import { bytesToString, hexToBytes, stringToBytes, toHex, type Hex } from 'viem'

/**
 * Category ids are the name's UTF-8 bytes, right-padded to 32 bytes, so they stay readable
 * in explorers. The owner registers the same ids with setCategory.
 */
export function categoryId(name: string): Hex {
  if (name.length === 0) throw new RangeError('category name cannot be empty')
  const bytes = stringToBytes(name)
  if (bytes.length > 32) throw new RangeError('category name is longer than 32 bytes')
  if (bytes.includes(0)) throw new RangeError('category name cannot contain a null byte')
  return toHex(bytes, { size: 32 })
}

/** Reverse of categoryId. Returns null for the zero id used by the hourly and daily windows. */
export function categoryName(id: Hex): string | null {
  const bytes = hexToBytes(id)
  const end = bytes.indexOf(0)
  const used = end === -1 ? bytes : bytes.slice(0, end)
  return used.length === 0 ? null : bytesToString(used)
}
