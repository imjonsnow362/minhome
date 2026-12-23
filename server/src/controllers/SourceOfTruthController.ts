import { Request, Response, NextFunction } from 'express'
import { sourceOfTruthService } from '../services/sourceOfTruthService'
import { taskService } from '../services/taskService'
import { auditLogService } from '../services/auditLogService'
import { patchSotBody } from '../validations/sourceOfTruth'
import { objectIdParam } from '../validations/common'
import { NotFoundError, HttpError } from '../errors'

export const SourceOfTruthController = {
  async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = objectIdParam.parse(req.params)
      const sot = await sourceOfTruthService.getByTransactionId(id)
      if (!sot) throw new NotFoundError('SourceOfTruth', id)
      res.json(sot)
    } catch (e) { next(e) }
  },

  async patch(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = objectIdParam.parse(req.params)
      const { changes } = patchSotBody.parse(req.body)

      const diff = await sourceOfTruthService.applyChanges(id, changes as { key: string; value: unknown }[])

      // Two side effects, both inline on the request path. Audit first: rules
      // can now write fields themselves (setField), and those entries must land
      // after the user's edit that caused them.
      await auditLogService.record(id, diff, req.currentUser.email)
      // The edit is already saved and logged. Rules must never turn it into an
      // error response: unexpected failures are logged and flagged instead.
      let rulesFailed = false
      try {
        await taskService.evaluate(id, diff, { editor: req.currentUser.email })
      } catch (err) {
        if (err instanceof HttpError) throw err
        rulesFailed = true
        // eslint-disable-next-line no-console
        console.error(`Rule evaluation failed for transaction ${id}:`, err)
      }

      res.json({ ok: true, changed: diff.map(c => c.key), ...(rulesFailed ? { rulesFailed: true } : {}) })
    } catch (e) { next(e) }
  },
}
