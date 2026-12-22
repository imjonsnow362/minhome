import { Request, Response, NextFunction } from 'express'
import { Customer } from '../models/Customer'
import { BadRequestError, NotFoundError } from '../errors'

declare global {
  namespace Express {
    interface Request {
      customerScope?: string
    }
  }
}

export async function currentCustomer(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.header('x-customer-id')?.trim()
    if (!header) return next()
    if (!/^[0-9a-fA-F]{24}$/.test(header)) throw new BadRequestError('x-customer-id must be a customer id')
    if (!(await Customer.exists({ _id: header }))) throw new NotFoundError('Customer', header)
    req.customerScope = header
    next()
  } catch (e) { next(e) }
}
