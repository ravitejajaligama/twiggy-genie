export type ErrorCode =
  | "NOT_FOUND" | "INVALID_INPUT" | "UNAUTHORIZED" | "EMAIL_TAKEN"
  | "ALLERGEN_BLOCKED" | "DIET_BLOCKED" | "RESTAURANT_CLOSED" | "OUT_OF_DELIVERY_AREA"
  | "DIFFERENT_RESTAURANT" | "OVER_MAX_TOTAL" | "CART_EMPTY" | "QUANTITY_LIMIT"
  | "CONFIRMATION_INVALID" | "CONFIRMATION_EXPIRED" | "CONFIRMATION_USED" | "CART_CHANGED"
  | "RECONFIRMATION_REQUIRED" | "CANNOT_CANCEL" | "NEEDS_USER_YES";

const STATUS: Partial<Record<ErrorCode, number>> = { NOT_FOUND: 404, INVALID_INPUT: 400, UNAUTHORIZED: 401 };

/** A refusal the caller can act on. Anything else that is thrown is a bug and surfaces as a 500. */
export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
  get status() {
    return STATUS[this.code] ?? 409;
  }
  toJSON() {
    return { code: this.code, message: this.message, ...this.details };
  }
}
