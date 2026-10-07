// modbus/schema/codec.ts

import {
  uint16ToRegister,
  registerToUInt16,
  int16ToRegister,
  registerToInt16,
  uint32ToRegisters,
  registersToUInt32,
  int32ToRegisters,
  registersToInt32,
  float32ToRegisters,
  registersToFloat32,
  float64ToRegisters,
  registersToFloat64,
  stringToRegisters,
  registersToString,
  bitmaskToRegister,
  registerToBitmask,
} from '../utils/converters.js';
import type {
  TSchemaField,
  TSchemaTable,
  TSchemaWordOrder,
  TSchemaEntry,
  ISchemaGroupDefinition,
  IGroupSubFieldDefinition,
  INumericFieldDefinition,
  IBooleanFieldDefinition,
  IBitmaskFieldDefinition,
  IStringFieldDefinition,
  TSchemaFieldType,
} from './types.js';

/**
 * Interface representing a codec for a specific schema field type.
 */
export interface IFieldTypeCodec {
  getRegisterLength: (field: TSchemaField) => number;
  decode: (
    field: TSchemaField,
    registers: number[],
    coils: boolean[],
    wordOrder: TSchemaWordOrder
  ) => unknown;
  encode: (
    field: TSchemaField,
    value: unknown,
    wordOrder: TSchemaWordOrder
  ) => { isBit: boolean; data: number | number[] | boolean };
}

/**
 * Central registry mapping schema field types to their respective codec implementations.
 */
export const TYPE_CODECS: Record<TSchemaFieldType, IFieldTypeCodec> = {
  uint16: {
    getRegisterLength: () => 1,
    decode: (_f, regs) => registerToUInt16(regs[0] ?? 0),
    encode: (_f, val) => ({ isBit: false, data: uint16ToRegister(Number(val)) }),
  },
  int16: {
    getRegisterLength: () => 1,
    decode: (_f, regs) => registerToInt16(regs[0] ?? 0),
    encode: (_f, val) => ({ isBit: false, data: int16ToRegister(Number(val)) }),
  },
  uint32: {
    getRegisterLength: () => 2,
    decode: (_f, regs, _c, wo) => registersToUInt32(regs.slice(0, 2), wo),
    encode: (_f, val, wo) => ({ isBit: false, data: uint32ToRegisters(Number(val), wo) }),
  },
  int32: {
    getRegisterLength: () => 2,
    decode: (_f, regs, _c, wo) => registersToInt32(regs.slice(0, 2), wo),
    encode: (_f, val, wo) => ({ isBit: false, data: int32ToRegisters(Number(val), wo) }),
  },
  float32: {
    getRegisterLength: () => 2,
    decode: (_f, regs, _c, wo) => registersToFloat32(regs.slice(0, 2), wo),
    encode: (_f, val, wo) => ({ isBit: false, data: float32ToRegisters(Number(val), wo) }),
  },
  float64: {
    getRegisterLength: () => 4,
    decode: (_f, regs, _c, wo) => registersToFloat64(regs.slice(0, 4), wo),
    encode: (_f, val, wo) => ({ isBit: false, data: float64ToRegisters(Number(val), wo) }),
  },
  boolean: {
    getRegisterLength: () => 1,
    decode: (field, regs) => {
      const boolField = field as IBooleanFieldDefinition;
      const raw = regs[0] ?? 0;
      if (boolField.bit !== undefined) {
        return ((raw >> boolField.bit) & 1) === 1;
      }
      return raw !== 0;
    },
    encode: (_f, val) => ({ isBit: false, data: val ? 1 : 0 }),
  },
  bitmask: {
    getRegisterLength: () => 1,
    decode: (field, regs) =>
      registerToBitmask(regs[0] ?? 0, (field as IBitmaskFieldDefinition).bits),
    encode: (field, val) => ({
      isBit: false,
      data: bitmaskToRegister(
        val as Record<string, boolean>,
        (field as IBitmaskFieldDefinition).bits
      ),
    }),
  },
  string: {
    getRegisterLength: field =>
      Math.max(1, Math.ceil(((field as IStringFieldDefinition).length || 2) / 2)),
    decode: (field, regs) => registersToString(regs, (field as IStringFieldDefinition).length),
    encode: (field, val) => ({
      isBit: false,
      data: stringToRegisters(String(val), (field as IStringFieldDefinition).length),
    }),
  },
};

/**
 * Checks whether a schema entry is a group definition.
 */
export function isSchemaGroup(entry: TSchemaEntry): entry is ISchemaGroupDefinition {
  return typeof entry === 'object' && entry !== null && 'group' in entry;
}

/**
 * Converts a group subfield definition into a synthetic TSchemaField for decoding/encoding.
 */
export function subFieldToField(
  subField: IGroupSubFieldDefinition,
  baseAddress: number,
  table: TSchemaTable = 'holding'
): TSchemaField {
  return {
    ...subField,
    address: baseAddress + subField.offset,
    table,
  } as TSchemaField;
}

/**
 * Calculates the total length in registers/bits required to cover all subfields in a group.
 */
export function getGroupLength(group: ISchemaGroupDefinition): number {
  const table = group.table ?? 'holding';
  const subFields = Object.values(group.group);
  if (subFields.length === 0) return 0;

  let maxSpan = 0;
  for (const sf of subFields) {
    const fieldLen = getFieldLength(subFieldToField(sf, group.address, table));
    const span = sf.offset + fieldLen;
    if (span > maxSpan) maxSpan = span;
  }
  return maxSpan;
}

/**
 * Returns the effective memory table for a field.
 * Defaults to 'coil' for booleans without a table, and 'holding' for other types.
 */
export function getFieldTable(field: TSchemaField): TSchemaTable {
  if (field.table) return field.table;
  return field.type === 'boolean' ? 'coil' : 'holding';
}

/**
 * Returns the number of 16-bit registers occupied by a field.
 * For coils/discrete inputs, this returns the bit length (1).
 */
export function getFieldLength(field: TSchemaField): number {
  const codec = TYPE_CODECS[field.type];
  return codec ? codec.getRegisterLength(field) : 1;
}

/**
 * Decodes a field value from raw register or coil arrays.
 *
 * @param field - The schema field definition.
 * @param registers - Slice of registers (for register tables).
 * @param coils - Slice of boolean bits (for coil/discrete tables).
 * @param defaultWordOrder - Default word order from the schema.
 * @returns Decoded value matching the field type.
 */
export function decodeFieldValue(
  field: TSchemaField,
  registers: number[],
  coils: boolean[],
  defaultWordOrder: TSchemaWordOrder = 'BE'
): unknown {
  const table = getFieldTable(field);
  const isBitTable = table === 'coil' || table === 'discrete';

  if (isBitTable) {
    return coils[0] ?? false;
  }

  const numField = field as INumericFieldDefinition;
  const wo = numField.wordOrder ?? defaultWordOrder;
  const codec = TYPE_CODECS[field.type];
  if (codec) {
    return codec.decode(field, registers, coils, wo);
  }
  return registers[0];
}

/**
 * Encodes a JavaScript value into Modbus write payload (number, number[] or boolean).
 */
export function encodeFieldValue(
  field: TSchemaField,
  value: unknown,
  defaultWordOrder: TSchemaWordOrder = 'BE'
): { isBit: boolean; data: number | number[] | boolean } {
  const table = getFieldTable(field);
  const isBit = table === 'coil' || table === 'discrete';

  if (isBit) {
    return { isBit: true, data: Boolean(value) };
  }

  const numField = field as INumericFieldDefinition;
  const wo = numField.wordOrder ?? defaultWordOrder;
  const codec = TYPE_CODECS[field.type];
  if (codec) {
    return codec.encode(field, value, wo);
  }

  throw new Error(`Unsupported write encoding for field type: ${field.type}`);
}
