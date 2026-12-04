import { z } from 'zod';

import { GuardrailError } from '../guardrails.ts';

/** Deliberately limited to the strict-output subset used by our shared schemas.
 * Reject unsupported constructs before a paid call instead of silently weakening them.
 * https://developers.openai.com/api/docs/guides/structured-outputs#supported-schemas
 */
export function toOpenAISchema(schema: z.ZodType) {
  try {
    const json = z.toJSONSchema(schema);
    delete json.$schema;
    if (json.type !== 'object' || json.anyOf || JSON.stringify(json).length > 32_000) {
      throw new Error('Unsupported root or schema size');
    }
    const keywords = new Set([
      'type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf',
      'enum', 'const', 'description', 'title', 'minimum', 'maximum', 'exclusiveMinimum',
      'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems', 'minLength', 'maxLength',
      'pattern', 'format',
    ]);
    const formats = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid']);
    let properties = 0;
    let enumValues = 0;
    function visit(node: unknown, depth: number): void {
      if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 10) {
        throw new Error('Unsupported schema node');
      }
      const value = node as Record<string, unknown>;
      if (Object.keys(value).some((key) => !keywords.has(key))) throw new Error('Unsupported keyword');
      const types = Array.isArray(value.type) ? value.type : [value.type];
      if (value.anyOf) {
        if (!Array.isArray(value.anyOf)) throw new Error('Invalid union');
        value.anyOf.forEach((part) => visit(part, depth + 1));
      } else if (types.some((type) => !['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(String(type)))) {
        throw new Error('Unsupported type');
      }
      if (value.format && !formats.has(String(value.format))) throw new Error('Unsupported format');
      if (value.enum) {
        if (!Array.isArray(value.enum)) throw new Error('Invalid enum');
        enumValues += value.enum.length;
        if (enumValues > 1000 || (value.enum.length > 250 &&
          value.enum.reduce((size, item) => size + String(item).length, 0) > 15_000)) {
          throw new Error('Enum limit exceeded');
        }
      }
      if (types.includes('object')) {
        const fields = value.properties as Record<string, unknown> | undefined;
        const keys = Object.keys(fields ?? {});
        const required = value.required;
        if (!fields || value.additionalProperties !== false || !Array.isArray(required) ||
          required.length !== keys.length || keys.some((key) => !required.includes(key))) {
          throw new Error('All object fields must be required and closed');
        }
        properties += keys.length;
        if (properties > 5000) throw new Error('Property limit exceeded');
        Object.values(fields).forEach((part) => visit(part, depth + 1));
      }
      if (types.includes('array')) visit(value.items, depth + 1);
    }
    visit(json, 1);
    return json;
  } catch {
    // Never expose schema metadata or raw Zod diagnostics.
    throw new GuardrailError('unsupported_response_schema');
  }
}
