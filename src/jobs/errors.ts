/**
 * A job that retrying cannot fix. The worker marks it failed immediately instead
 * of burning five attempts (and five minutes of backoff) on a closed window or a
 * missing conversation.
 */
export class PermanentJobError extends Error {
  constructor(
    readonly reason: string,
    message?: string,
  ) {
    super(message ?? reason);
    this.name = 'PermanentJobError';
  }
}

/** Free-form WhatsApp messages are only allowed inside the 24h service window. */
export class WindowClosedError extends PermanentJobError {
  constructor() {
    super('window_closed', 'The guest has not messaged in the last 24 hours.');
    this.name = 'WindowClosedError';
  }
}
