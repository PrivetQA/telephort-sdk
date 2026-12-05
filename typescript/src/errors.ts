import type { TelephortErrorBody } from './types.js';

export class TelephortApiError extends Error {
  readonly name = 'TelephortApiError';

  constructor(
    message: string,
    readonly status: number,
    readonly body?: TelephortErrorBody | unknown,
  ) {
    super(message);
  }
}

export class TelephortAutomationError extends Error {
  readonly name = 'TelephortAutomationError';

  constructor(
    message: string,
    readonly code = 'automation_error',
    readonly causeValue?: unknown,
  ) {
    super(message);
  }
}
