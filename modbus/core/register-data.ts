// modbus/core/register-data.ts

import {
  registerToInt16,
  registerToUInt16,
  registersToUInt32,
  registersToInt32,
  registersToFloat32,
  registersToFloat64,
  type TWordOrder,
} from '../utils/converters.js';

/**
 * RegisterData wraps an array of 16-bit Modbus register values and provides
 * type-conversion and sub-selection methods.
 *
 * Extends Array<number> so existing code (index access, .length, .map, etc.)
 * continues to work without changes.
 */
class RegisterData extends Array<number> {
  /**
   * Creates a RegisterData from a plain number[] returned by the protocol parser.
   * Uses push() to avoid Array constructor ambiguity: new Array(0) creates []
   * instead of [0], so spreading [0] into super() breaks.
   */
  static from(registers: number[]): RegisterData {
    const instance = new RegisterData();
    instance.push(...registers);
    return instance;
  }

  constructor(...args: number[]) {
    super(...args);
    Object.setPrototypeOf(this, RegisterData.prototype);
  }

  // ── Sub-selection ───────────────────────────────────────────

  /**
   * Returns a new RegisterData containing `count` registers starting at `offset`.
   * If `count` is omitted, selects 1 register.
   */
  sub(offset: number, count?: number): RegisterData {
    const len = count ?? 1;
    if (offset < 0 || offset + len > this.length) {
      throw new RangeError(`sub(${offset}, ${len}) out of range for ${this.length} registers`);
    }
    return RegisterData.from(this.slice(offset, offset + len) as number[]);
  }

  /**
   * Returns a new RegisterData containing only the registers at the specified indices.
   * Indices can be non-contiguous — the order you pass determines the order in the result.
   *
   * **Important**: For multi-register conversions (UInt32, Int32, Float32, Float64),
   * the order of indices determines the word order. For example, `.pick(1, 0)` with
   * `asFloat32()` will treat register 1 as the high word and register 0 as the low word
   * (equivalent to word-swap / LE word order).
   */
  pick(...indices: number[]): RegisterData {
    if (indices.length === 0) {
      throw new RangeError('pick() requires at least one index');
    }
    for (const idx of indices) {
      if (idx < 0 || idx >= this.length) {
        throw new RangeError(`pick index ${idx} out of range for ${this.length} registers`);
      }
    }
    return RegisterData.from(indices.map(i => this[i]!));
  }

  // ── Array conversions ──────────────────────────────────────

  /** Each register as unsigned 16-bit (identity — same as raw values). */
  asUInt16(): number[] {
    const result: number[] = new Array(this.length);
    for (let i = 0; i < this.length; i++) {
      result[i] = registerToUInt16(this[i]!);
    }
    return result;
  }

  /** Each register as signed 16-bit (−32768 … 32767). */
  asInt16(): number[] {
    const result: number[] = new Array(this.length);
    for (let i = 0; i < this.length; i++) {
      result[i] = registerToInt16(this[i]!);
    }
    return result;
  }

  /** Pairs of registers → unsigned 32-bit values. */
  asUInt32(wordOrder: TWordOrder = 'BE'): number[] {
    this._assertEven('asUInt32');
    const count = this.length >> 1;
    const result: number[] = new Array(count);
    for (let i = 0; i < count; i++) {
      result[i] = registersToUInt32([this[i * 2]!, this[i * 2 + 1]!], wordOrder);
    }
    return result;
  }

  /** Pairs of registers → signed 32-bit values. */
  asInt32(wordOrder: TWordOrder = 'BE'): number[] {
    this._assertEven('asInt32');
    const count = this.length >> 1;
    const result: number[] = new Array(count);
    for (let i = 0; i < count; i++) {
      result[i] = registersToInt32([this[i * 2]!, this[i * 2 + 1]!], wordOrder);
    }
    return result;
  }

  /** Pairs of registers → IEEE 754 single-precision floats. */
  asFloat32(wordOrder: TWordOrder = 'BE'): number[] {
    this._assertEven('asFloat32');
    const count = this.length >> 1;
    const result: number[] = new Array(count);
    for (let i = 0; i < count; i++) {
      result[i] = registersToFloat32([this[i * 2]!, this[i * 2 + 1]!], wordOrder);
    }
    return result;
  }

  /** Groups of 4 registers → IEEE 754 double-precision floats. */
  asFloat64(wordOrder: TWordOrder = 'BE'): number[] {
    this._assertMultipleOf4('asFloat64');
    const count = this.length >> 2;
    const result: number[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const idx = i * 4;
      result[i] = registersToFloat64(
        [this[idx]!, this[idx + 1]!, this[idx + 2]!, this[idx + 3]!],
        wordOrder
      );
    }
    return result;
  }

  // ── Scalar conversions (first value only) ──────────────────

  /** Returns the first register as an unsigned 16-bit value. */
  asUInt16Scalar(): number {
    this._assertNonEmpty('asUInt16Scalar');
    return registerToUInt16(this[0]!);
  }

  /** Returns the first register as a signed 16-bit value. */
  asInt16Scalar(): number {
    this._assertNonEmpty('asInt16Scalar');
    return registerToInt16(this[0]!);
  }

  /** Returns the first pair of registers as an unsigned 32-bit value. */
  asUInt32Scalar(wordOrder: TWordOrder = 'BE'): number {
    return this.sub(0, 2).asUInt32(wordOrder)[0]!;
  }

  /** Returns the first pair of registers as a signed 32-bit value. */
  asInt32Scalar(wordOrder: TWordOrder = 'BE'): number {
    return this.sub(0, 2).asInt32(wordOrder)[0]!;
  }

  /** Returns the first pair of registers as an IEEE 754 single-precision float. */
  asFloat32Scalar(wordOrder: TWordOrder = 'BE'): number {
    return this.sub(0, 2).asFloat32(wordOrder)[0]!;
  }

  /** Returns the first group of 4 registers as an IEEE 754 double-precision float. */
  asFloat64Scalar(wordOrder: TWordOrder = 'BE'): number {
    return this.sub(0, 4).asFloat64(wordOrder)[0]!;
  }

  // ── Internal helpers ───────────────────────────────────────

  /**
   * Asserts that the register data is not empty.
   * @param method - The name of the method that requires non-empty data.
   */
  private _assertNonEmpty(method: string): void {
    if (this.length === 0) {
      throw new RangeError(`${method} requires at least 1 register, got 0`);
    }
  }

  /**
   * Asserts that the register data has an even number of registers (≥2).
   * @param method - The name of the method that requires an even number of registers.
   */
  private _assertEven(method: string): void {
    if (this.length === 0 || this.length % 2 !== 0) {
      throw new RangeError(
        `${method} requires an even number of registers (≥2), got ${this.length}`
      );
    }
  }

  /**
   * Asserts that the register data has a multiple of 4 registers (≥4).
   * @param method - The name of the method that requires a multiple of 4 registers.
   */
  private _assertMultipleOf4(method: string): void {
    if (this.length === 0 || this.length % 4 !== 0) {
      throw new RangeError(`${method} requires a multiple of 4 registers (≥4), got ${this.length}`);
    }
  }
}

export default RegisterData;
