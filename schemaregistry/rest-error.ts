/**
 * Represents a REST error.
 */
export class RestError extends Error {
  status: number;
  errorCode: number;
  /** The wait requested by the Retry-After header, if any, before the retriesMaxWaitMs cap. */
  retryAfterMs?: number;

  /**
   * Creates a new REST error.
   * @param message - The error message.
   * @param status - The HTTP status code.
   * @param errorCode - The error code.
   * @param retryAfterMs - The wait requested by the Retry-After header, if any.
   */
  constructor(message: string, status: number, errorCode: number, retryAfterMs?: number) {
    super(message + "; Error code: " + errorCode);
    this.status = status;
    this.errorCode = errorCode;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}
