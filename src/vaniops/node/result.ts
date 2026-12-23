export const hints = {
  "SESSION_NOT_FOUND": "The session is not active. Ask the fitter to restart the session.",
  "ASSET_NOT_BOUND": "This session is bound to another asset. Start a new session.",
  "ISOLATION_ACK_MISSING": "Ask for the isolation acknowledgement first: call request_confirmation with kind isolation_ack and speak the say_hint.",
  "PERMIT_NOT_ACTIVE": "The permit system shows no active permit. Ask him to have the supervisor issue it; never claim it exists.",
  "RESERVE_APPROVAL_MISSING": "Ask for the reserve approval: call request_confirmation with kind reserve_part.",
  "PREREQUISITE_MISSING": "Earlier steps are missing (isolation acknowledgement and an active permit). Follow the flow in order.",
  "CHALLENGE_NOT_FOUND": "That confirmation does not exist. Request a new confirmation.",
  "CHALLENGE_EXPIRED": "The confirmation expired. Request a new confirmation and re-ask.",
  "CHALLENGE_MISMATCH": "The confirmation was for a different asset or part. Request a new confirmation.",
  "INVALID_ARGUMENT": "An argument is invalid. Check the arguments and try once more.",
  "PART_NOT_FOUND": "No such part. Read back the part code and ask him to repeat it.",
  "PART_AMBIGUOUS": "The part code is ambiguous. Read back the candidates and ask.",
  "PART_NOT_COMPATIBLE": "That part is not on this drive's data sheet. State the listed part instead.",
  "OUT_OF_STOCK": "None available. Say so and offer to flag the supervisor.",
  "DB_ERROR": "The system cannot check right now. Say so and offer the supervisor.",
  "RATE_LIMITED": "Too many sessions right now. Try again in a few minutes.",
  "DAILY_LIMIT_REACHED": "The daily usage limit was reached. Try again tomorrow.",
  "KILL_SWITCH": "The service is paused by the operators. Try again later.",
  "MODEL_UNAVAILABLE": "The voice assistant is unavailable. Ask him to try again in a minute or call the supervisor.",
  "FORBIDDEN": "This account is not allowed to do that.",
  "SELF_APPROVAL": "A supervisor other than the session owner must issue the permit.",
  "INTERNAL_ERROR": "Something went wrong. Say so briefly and offer the supervisor.",
  "BAD_TOKEN": "The access token is missing or wrong. Sign in again.",
  "BAD_ORIGIN": "This page origin is not allowed.",
  "BAD_MESSAGE": "The message was not understood.",
  "ACTIVE_SESSIONS": "Another session is live. Try again when it has ended."
} as const;

export type ErrorCode = keyof typeof hints;
export interface ToolResult {
  success: boolean;
  code: string;
  error: string | null;
  data: Record<string, unknown>;
  hint: string | null;
}

export function ok(data: Record<string, unknown> = {}, code = "OK"): ToolResult {
  return { success: true, code, error: null, data, hint: null };
}

export function fail(code: ErrorCode, error: string, data: Record<string, unknown> = {}): ToolResult {
  return { success: false, code, error, data, hint: hints[code] };
}
