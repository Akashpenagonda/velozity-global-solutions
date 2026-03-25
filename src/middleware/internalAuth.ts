import { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { UnauthorizedError } from '../utils/errors';

export function internalAuth(req: Request, _res: Response, next: NextFunction): void {
  const key = req.headers['x-internal-key'];
  if (key !== config.INTERNAL_API_KEY) {
    throw new UnauthorizedError('Invalid internal API key');
  }
  next();
}
