import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/** The header a request id is accepted from, and echoed back on. */
export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Length and shape are constrained before an inbound value is accepted, because
 * the id ends up in every log line for that request. An unconstrained header
 * would allow log forging — newlines and ANSI escapes injected into the log
 * stream — as well as unbounded log lines.
 */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export interface RequestWithId extends Request {
  requestId?: string;
}

/**
 * Gives every request a correlation id.
 *
 * This is what makes a member's "it didn't work" report traceable: the id is
 * returned in the response header, appears in every log line for that request,
 * and is included in every error body. Without it a 500 has no handle.
 *
 * Registered as a plain Express middleware rather than a Nest middleware class,
 * so it runs before routing on every path — including ones that will 404 — and
 * is unaffected by Nest 11's changed wildcard route syntax.
 *
 * An inbound id is honoured so a request can be followed across the frontend
 * and the API, but only when it is well-formed.
 */
export function requestIdMiddleware(
  req: RequestWithId,
  res: Response,
  next: NextFunction,
): void {
  const inbound = req.headers[REQUEST_ID_HEADER];
  const candidate = Array.isArray(inbound) ? inbound[0] : inbound;

  const requestId =
    candidate && SAFE_REQUEST_ID.test(candidate) ? candidate : randomUUID();

  req.requestId = requestId;
  res.setHeader(REQUEST_ID_HEADER, requestId);
  next();
}
