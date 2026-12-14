import { z } from 'zod'
import { requiredReasonField } from '@/utils/schemas'

// The rules of the backend's subscriptions.schemas.js, so a form saves a round trip for what needs no data. The messages are translation keys (<Field> translates them);
// the backend stays the authority (a code already taken, a module that is not offered).

const moduleName = z.string().trim().min(2, 'validation.nameMin').max(100, 'validation.nameMax')
const description = z.string().trim().max(500, 'subscriptions.validation.descriptionMax')

// ^[A-Z][A-Z0-9_]{1,63}$ : 2-64 characters, capitals, digits and underscores, starting with a capital. The code of a plan never changes.
export const planCodeField = z.string().trim().min(1, 'validation.required').regex(/^[A-Z][A-Z0-9_]{1,63}$/, 'subscriptions.validation.planCode')

export const catalogModuleSchema = z.object({ name: moduleName, description, isActive: z.boolean() })

export const createPlanSchema = z.object({
  code: planCodeField,
  name: moduleName,
  description,
  moduleCodes: z.array(z.string()).max(50, 'subscriptions.validation.tooManyModules'),
})

export const editPlanSchema = z.object({ name: moduleName, description, isActive: z.boolean() })

export const reasonSchema = z.object({ reason: requiredReasonField })

/** '' -> null: an emptied description is cleared on the backend (`description: null`); a plan is created with the key left out instead. */
export const descriptionOrNull = (value) => {
  const text = (value ?? '').trim()
  return text === '' ? null : text
}
