import { Schema, model } from 'mongoose'

// Last verdict of a rule on a transaction. Lets the engine act only when a
// condition BECOMES true, and undo (clear flags) when it stops being true.
const ruleStateSchema = new Schema({
  taskDefinitionId: { type: Schema.Types.ObjectId, ref: 'TaskDefinition', required: true },
  transactionId: { type: Schema.Types.ObjectId, ref: 'Transaction', required: true },
  met: { type: Boolean, required: true },
})
ruleStateSchema.index({ taskDefinitionId: 1, transactionId: 1 }, { unique: true })
ruleStateSchema.index({ transactionId: 1 })

export const RuleState = model('RuleState', ruleStateSchema)
