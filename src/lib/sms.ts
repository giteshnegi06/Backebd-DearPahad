/**
 * Sends a code by SMS. No SMS service is connected yet: while SMS_MODE is "default" every code is
 * DEFAULT_OTP and nothing is sent.
 *
 * To connect one (MSG91, Twilio, Brevo SMS …): add its name to SMS_MODE and its keys in config/env.ts,
 * and call it here. Indian operators only deliver texts registered on the DLT platform.
 */
export async function sendSmsCode(_phone: string, _code: string): Promise<void> {
  throw new Error("No SMS service is connected, see src/lib/sms.ts");
}
