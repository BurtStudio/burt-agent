/** Single trusted administrator boundary for HTTP and terminal WebSocket. */
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { isAbsolute } from "node:path";

export type AccessRequest = Pick<IncomingMessage, "headers" | "rawHeaders" | "method">;
export interface WebAccessPolicy {
  readonly origin: string;
  authorize(request: AccessRequest, upgrade?: boolean): 401 | 403 | null;
}

const digest = (value: Uint8Array) => createHash("sha256").update(value).digest();
function fail(): never {
  // Do not include credential values, filesystem paths or underlying OS errors.
  throw new Error("Invalid web access configuration: require a private BURT_ADMIN_PASSWORD_FILE, BURT_ADMIN_USER and exact HTTPS BURT_PUBLIC_ORIGIN");
}

export function loadWebAccessPolicy(env: NodeJS.ProcessEnv = process.env): WebAccessPolicy {
  const username = env.BURT_ADMIN_USER ?? "burt";
  const origin = env.BURT_PUBLIC_ORIGIN;
  const file = env.BURT_ADMIN_PASSWORD_FILE;
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(username) || !origin || !file || !isAbsolute(file)) fail();
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password) fail();
  } catch { fail(); }
  let descriptor: number | undefined;
  let expected: Buffer;
  const bytes = Buffer.alloc(4097);
  try {
    if (realpathSync(file) !== file) fail();
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || metadata.size > 4096 || (metadata.mode & 0o077) !== 0 ||
        (metadata.uid !== 0 && metadata.uid !== process.getuid?.())) fail();
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > 4096) fail();
    const password = bytes.subarray(0, length).toString("utf8").replace(/\r?\n$/, "");
    if (Buffer.byteLength(password) < 16 || Buffer.byteLength(password) > 1024 || /[\x00-\x1f\x7f]/.test(password) || password.includes("\ufffd")) fail();
    expected = digest(Buffer.from(`${username}:${password}`, "utf8"));
  } catch { fail(); }
  finally { bytes.fill(0); if (descriptor !== undefined) closeSync(descriptor); }

  return Object.freeze({
    origin,
    authorize(request: AccessRequest, upgrade = false): 401 | 403 | null {
      const raw = request.rawHeaders ?? [];
      const headerCount = (key: string) => raw.filter((_, index) => index % 2 === 0 && raw[index].toLowerCase() === key).length;
      const authorization = request.headers.authorization;
      if (headerCount("authorization") > 1 || typeof authorization !== "string" || authorization.length > 8192) return 401;
      const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
      if (!match) return 401;
      const candidate = Buffer.from(match[1], "base64");
      if (candidate.toString("base64") !== match[1]) return 401;
      const actual = digest(candidate);
      candidate.fill(0);
      if (!timingSafeEqual(actual, expected)) return 401;
      const suppliedOrigin = request.headers.origin;
      const requiresOrigin = upgrade || !["GET", "HEAD"].includes(request.method ?? "");
      if (headerCount("origin") > 1 || (requiresOrigin && suppliedOrigin !== origin) ||
          (suppliedOrigin !== undefined && suppliedOrigin !== origin)) return 403;
      return null;
    },
  });
}

export const AUTH_CHALLENGE = 'Basic realm="Burt administrator", charset="UTF-8"';
