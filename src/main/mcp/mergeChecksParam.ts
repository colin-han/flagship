import { z } from 'zod'
import { MERGE_CHECK_FIELDS, type FieldSpec, type FieldTable } from '../../shared/mergeCheckFields'
import type { MergeChecks } from '../../shared/mergeChecks'
import { MODEL_SLOTS } from '../../shared/modelProfiles'

/** 合并检查的工具参数：形状和说明由 shared/mergeCheckFields.ts 得出，细节（单行、条数、重名等）由 normalizeMergeChecks 校验。 */

function schemaOf(f: FieldSpec): z.ZodType {
  switch (f.type) {
    case 'text':
      return z.string()
    case 'flag':
      return z.boolean()
    case 'slot':
      return z.enum(MODEL_SLOTS)
    case 'lines':
      return z.array(z.string())
    case 'object':
      return objectOf(f.fields)
    case 'list':
      return z.array(objectOf(f.fields))
  }
}

const objectOf = (fields: FieldTable): z.ZodType =>
  z.object(Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, (f.optional ? schemaOf(f).optional() : schemaOf(f)).describe(f.desc)]))).strict()

export const mergeChecksParam = objectOf(MERGE_CHECK_FIELDS) as z.ZodType<MergeChecks>
