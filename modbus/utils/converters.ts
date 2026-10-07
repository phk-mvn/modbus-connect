// modbus/utils/converters.ts

/**
 * Pure conversion utilities for Modbus 16-bit registers and numbers/types:
 * - uint16, int16
 * - uint32, int32
 * - float32, float64
 * - string, bitmask
 *
 * Provides a single source of truth for word ordering ('BE' vs 'LE')
 * and IEEE 754 floating point translation.
 */

export type TWordOrder = 'BE' | 'LE';

// ── Private helpers for 4-byte and 8-byte packing/unpacking ──

const pack4Bytes = (
  setter: (view: DataView) => void,
  wordOrder: TWordOrder = 'BE'
): [number, number] => {
  const buf = new ArrayBuffer(4);
  setter(new DataView(buf));
  const u8 = new Uint8Array(buf);
  const w1 = ((u8[0]! << 8) | u8[1]!) >>> 0;
  const w2 = ((u8[2]! << 8) | u8[3]!) >>> 0;
  return wordOrder === 'LE' ? [w2, w1] : [w1, w2];
};

const unpack4Bytes = (
  registers: [number, number] | number[],
  wordOrder: TWordOrder = 'BE',
  getter: (view: DataView) => number
): number => {
  const buf = new ArrayBuffer(4);
  const u8 = new Uint8Array(buf);
  const ordered =
    wordOrder === 'LE'
      ? [registers[1] ?? 0, registers[0] ?? 0]
      : [registers[0] ?? 0, registers[1] ?? 0];
  u8[0] = (ordered[0]! >> 8) & 0xff;
  u8[1] = ordered[0]! & 0xff;
  u8[2] = (ordered[1]! >> 8) & 0xff;
  u8[3] = ordered[1]! & 0xff;
  return getter(new DataView(buf));
};

const pack8Bytes = (
  setter: (view: DataView) => void,
  wordOrder: TWordOrder = 'BE'
): [number, number, number, number] => {
  const buf = new ArrayBuffer(8);
  setter(new DataView(buf));
  const u8 = new Uint8Array(buf);
  const w1 = ((u8[0]! << 8) | u8[1]!) >>> 0;
  const w2 = ((u8[2]! << 8) | u8[3]!) >>> 0;
  const w3 = ((u8[4]! << 8) | u8[5]!) >>> 0;
  const w4 = ((u8[6]! << 8) | u8[7]!) >>> 0;
  return wordOrder === 'LE' ? [w4, w3, w2, w1] : [w1, w2, w3, w4];
};

const unpack8Bytes = (
  registers: [number, number, number, number] | number[],
  wordOrder: TWordOrder = 'BE',
  getter: (view: DataView) => number
): number => {
  const buf = new ArrayBuffer(8);
  const u8 = new Uint8Array(buf);
  const ordered =
    wordOrder === 'LE'
      ? [registers[3] ?? 0, registers[2] ?? 0, registers[1] ?? 0, registers[0] ?? 0]
      : [registers[0] ?? 0, registers[1] ?? 0, registers[2] ?? 0, registers[3] ?? 0];
  for (let i = 0; i < 4; i++) {
    u8[i * 2] = (ordered[i]! >> 8) & 0xff;
    u8[i * 2 + 1] = ordered[i]! & 0xff;
  }
  return getter(new DataView(buf));
};

// ── 16-bit Integer conversions ───────────────────────────────

/**
 * Converts a number to an unsigned 16-bit Modbus register value (0 - 65535).
 */
export const uint16ToRegister = (val: number): number => {
  return Math.round(Number(val)) & 0xffff;
};

/**
 * Converts a 16-bit register value to an unsigned 16-bit number.
 */
export const registerToUInt16 = (reg: number): number => {
  return reg & 0xffff;
};

/**
 * Converts a signed 16-bit number (-32768 to 32767) to a 16-bit register value.
 */
export const int16ToRegister = (val: number): number => {
  const unscaled = Math.round(Number(val));
  return (unscaled < 0 ? unscaled + 0x10000 : unscaled) & 0xffff;
};

/**
 * Converts a 16-bit register value to a signed 16-bit integer (-32768 to 32767).
 */
export const registerToInt16 = (reg: number): number => {
  const v = reg & 0xffff;
  return v > 0x7fff ? v - 0x10000 : v;
};

// ── 32-bit Integer conversions ───────────────────────────────

/**
 * Converts a signed 32-bit integer to two 16-bit Modbus registers.
 */
export const int32ToRegisters = (val: number, wordOrder: TWordOrder = 'BE'): [number, number] => {
  return pack4Bytes(v => v.setInt32(0, Math.round(Number(val)), false), wordOrder);
};

/**
 * Converts two 16-bit Modbus registers to a signed 32-bit integer.
 */
export const registersToInt32 = (
  registers: [number, number] | number[],
  wordOrder: TWordOrder = 'BE'
): number => {
  return unpack4Bytes(registers, wordOrder, v => v.getInt32(0, false));
};

/**
 * Converts an unsigned 32-bit integer to two 16-bit Modbus registers.
 */
export const uint32ToRegisters = (val: number, wordOrder: TWordOrder = 'BE'): [number, number] => {
  return pack4Bytes(v => v.setUint32(0, Math.round(Number(val)), false), wordOrder);
};

/**
 * Converts two 16-bit Modbus registers to an unsigned 32-bit integer.
 */
export const registersToUInt32 = (
  registers: [number, number] | number[],
  wordOrder: TWordOrder = 'BE'
): number => {
  return unpack4Bytes(registers, wordOrder, v => v.getUint32(0, false));
};

// ── Floating Point conversions (IEEE 754) ────────────────────

/**
 * Converts a 32-bit floating point number to two 16-bit Modbus registers.
 */
export const float32ToRegisters = (val: number, wordOrder: TWordOrder = 'BE'): [number, number] => {
  return pack4Bytes(v => v.setFloat32(0, Number(val), false), wordOrder);
};

/**
 * Converts two 16-bit Modbus registers to a 32-bit floating point number.
 */
export const registersToFloat32 = (
  registers: [number, number] | number[],
  wordOrder: TWordOrder = 'BE'
): number => {
  return unpack4Bytes(registers, wordOrder, v => v.getFloat32(0, false));
};

/**
 * Converts a 64-bit floating point number to four 16-bit Modbus registers.
 */
export const float64ToRegisters = (
  val: number,
  wordOrder: TWordOrder = 'BE'
): [number, number, number, number] => {
  return pack8Bytes(v => v.setFloat64(0, Number(val), false), wordOrder);
};

/**
 * Converts four 16-bit Modbus registers to a 64-bit floating point number.
 */
export const registersToFloat64 = (
  registers: [number, number, number, number] | number[],
  wordOrder: TWordOrder = 'BE'
): number => {
  return unpack8Bytes(registers, wordOrder, v => v.getFloat64(0, false));
};

// ── String conversions ───────────────────────────────────────

/**
 * Encodes an ASCII/Latin-1 string into an array of 16-bit Modbus registers (2 chars per register).
 */
export const stringToRegisters = (str: string, length?: number): number[] => {
  const maxLen = length ?? str.length;
  const regCount = Math.max(1, Math.ceil(maxLen / 2));
  const registers: number[] = new Array(regCount).fill(0);
  for (let i = 0; i < maxLen && i < str.length; i++) {
    const regIndex = Math.floor(i / 2);
    const charCode = str.charCodeAt(i) & 0xff;
    if (i % 2 === 0) {
      registers[regIndex]! |= (charCode << 8) & 0xff00;
    } else {
      registers[regIndex]! |= charCode & 0x00ff;
    }
  }
  return registers;
};

/**
 * Decodes an array of 16-bit registers into a trimmed string (2 chars per register).
 */
export const registersToString = (registers: number[], length?: number): string => {
  const maxLen = length ?? registers.length * 2;
  let str = '';
  for (const reg of registers) {
    const c1 = (reg >> 8) & 0xff;
    const c2 = reg & 0xff;
    if (c1 === 0 || str.length >= maxLen) break;
    str += String.fromCharCode(c1);
    if (c2 === 0 || str.length >= maxLen) break;
    str += String.fromCharCode(c2);
  }
  return str.trim();
};

// ── Bitmask conversions ──────────────────────────────────────

/**
 * Encodes a dictionary of boolean bit flags into a single 16-bit register.
 */
export const bitmaskToRegister = (
  values: Record<string, boolean>,
  bits: Record<string, number>
): number => {
  let raw = 0;
  for (const [key, bitPos] of Object.entries(bits)) {
    if (values[key]) {
      raw |= 1 << bitPos;
    }
  }
  return raw & 0xffff;
};

/**
 * Decodes a 16-bit register value into a dictionary of boolean flags.
 */
export const registerToBitmask = (
  raw: number,
  bits: Record<string, number>
): Record<string, boolean> => {
  const result: Record<string, boolean> = {};
  for (const [key, bitPos] of Object.entries(bits)) {
    result[key] = ((raw >> bitPos) & 1) === 1;
  }
  return result;
};

export default {
  uint16ToRegister,
  registerToUInt16,
  int16ToRegister,
  registerToInt16,
  int32ToRegisters,
  registersToInt32,
  uint32ToRegisters,
  registersToUInt32,
  float32ToRegisters,
  registersToFloat32,
  float64ToRegisters,
  registersToFloat64,
  stringToRegisters,
  registersToString,
  bitmaskToRegister,
  registerToBitmask,
};
