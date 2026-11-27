export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

/** The request conflicts with the current state (e.g. reviewing a superseded version). */
export class ConflictError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

/** A worker tried to act on a version it no longer holds (lease expired and reclaimed, or superseded). */
export class ClaimLostError extends Error {
  constructor(versionId: string) {
    super(`lost the extraction claim on version ${versionId}`);
    this.name = 'ClaimLostError';
  }
}
