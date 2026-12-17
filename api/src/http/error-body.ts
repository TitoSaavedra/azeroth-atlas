/** One validation problem of an error body. */
export interface ErrorDetail {
  path: string;
  problem: string;
}

/** The body of every route-data error response: `{ error, message, details }`. */
export interface ErrorBody {
  error: string;
  message: string;
  details: ErrorDetail[];
}

/**
 * Build an error response body.
 *
 * @param code - Machine-readable error code.
 * @param message - Fixed human-readable text for the code.
 * @param details - Validation problems; defaults to none.
 * @returns The body with `details` always present.
 */
export function errorBody(code: string, message: string, details: ErrorDetail[] = []): ErrorBody {
  return { error: code, message, details };
}
