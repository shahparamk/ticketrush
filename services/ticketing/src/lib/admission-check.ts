import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { error } from "./http.ts";

// The switch: off until the buyer site has its queue screen (5b), so turning on the waiting room can't
// break the live site. Terraform sets it on the authorizer and on the hold and orders functions together.
export const admissionRequiredFromEnv = (): boolean => process.env.ADMISSION_REQUIRED === "true";

// The authorizer has already checked that the pass is genuine, unexpired and issued to this buyer.
// What it can't check is the event: its answers are cached by header, not by URL. So the hold and orders
// handlers compare the pass's event with the one in the request. A missing event is refused too, so a
// wiring mistake in Terraform can never let anyone skip the line.
export function admissionError(
  required: boolean,
  admittedEventId: string | undefined,
  eventId: string,
): APIGatewayProxyStructuredResultV2 | null {
  if (!required) return null;
  if (!admittedEventId) return error(403, "ADMISSION_REQUIRED", "Join the waiting room for this event first");
  if (admittedEventId !== eventId) return error(403, "PASS_FOR_ANOTHER_EVENT", "Your admission pass is for a different event");
  return null;
}