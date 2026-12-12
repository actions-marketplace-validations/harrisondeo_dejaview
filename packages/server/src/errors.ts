export class HttpError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 413, message: string, readonly details?: unknown) {
    super(message);
  }
}
