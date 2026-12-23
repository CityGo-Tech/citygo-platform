import {
  randomBytes,
  scrypt as callbackScrypt,
  timingSafeEqual,
  createHash,
  createHmac,
} from "node:crypto";
import { promisify } from "node:util";
const scrypt = promisify(callbackScrypt);
export const tokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");
// The random session credential is the HMAC key. A MAX web credential does
// not match a first-party session hash or depend on the messenger bot token.
export const maxWebSessionHash = (token: string) =>
  createHmac("sha256", token).update("CityGoMaxWebSessionV1").digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");
export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const key = (await scrypt(password, salt, 64)) as Buffer;
  return salt + ":" + key.toString("hex");
}
export async function verifyPassword(password: string, hash: string) {
  const [salt, value] = hash.split(":");
  if (!salt || !value) return false;
  const actual = (await scrypt(password, salt, 64)) as Buffer;
  const expected = Buffer.from(value, "hex");
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}
