import { Injectable } from "@nestjs/common";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { PlusSecretStore } from "./plus-secret.store.js";
import type { PlusSessionPayload, PlusTxPayload } from "./plus.types.js";

interface EnvelopePart {
  v: number;
  iv: Buffer;
  data: Buffer;
  tag: Buffer;
}

/**
 * AES-256-GCM envelope for the two GameVault+ cookies.
 *
 * The session cookie contains the broker session handle and the cached
 * licence. HttpOnly keeps it away from page JavaScript; encryption keeps the
 * handle away from the user agent and makes tampering detectable.
 */
@Injectable()
export class PlusCookieCodec {
  constructor(private readonly secrets: PlusSecretStore) {}

  sealSession(payload: PlusSessionPayload): string {
    return this.seal(payload);
  }

  openSession(value: string | undefined): PlusSessionPayload | null {
    const parsed = this.open(value);
    return isSessionPayload(parsed) ? parsed : null;
  }

  sealTx(payload: PlusTxPayload): string {
    return this.seal(payload);
  }

  openTx(value: string | undefined): PlusTxPayload | null {
    const parsed = this.open(value);
    return isTxPayload(parsed) ? parsed : null;
  }

  private seal(payload: unknown): string {
    const key = this.secrets.getKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(payload), "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return [
      "v1",
      iv.toString("base64url"),
      encrypted.toString("base64url"),
      tag.toString("base64url"),
    ].join(".");
  }

  private open(value: string | undefined): unknown {
    if (!value || value.length > 8_192) return null;
    const parts = value.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") return null;
    try {
      const envelope: EnvelopePart = {
        v: 1,
        iv: Buffer.from(parts[1], "base64url"),
        data: Buffer.from(parts[2], "base64url"),
        tag: Buffer.from(parts[3], "base64url"),
      };
      if (envelope.iv.length !== 12 || envelope.tag.length !== 16) return null;
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.secrets.getKey(),
        envelope.iv,
      );
      decipher.setAuthTag(envelope.tag);
      const plain = Buffer.concat([
        decipher.update(envelope.data),
        decipher.final(),
      ]);
      return JSON.parse(plain.toString("utf8")) as unknown;
    } catch {
      return null;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isSessionPayload(value: unknown): value is PlusSessionPayload {
  if (!isRecord(value) || value.v !== 1) return false;
  return (
    typeof value.brokerSession === "string" &&
    typeof value.displayName === "string" &&
    typeof value.entitled === "boolean" &&
    typeof value.status === "string" &&
    isStringOrNull(value.licenseModel) &&
    isStringOrNull(value.currentPeriodStart) &&
    isStringOrNull(value.currentPeriodEnd) &&
    typeof value.checkedAt === "string" &&
    typeof value.stale === "boolean" &&
    isStringOrNull(value.error) &&
    typeof value.sessionExpired === "boolean" &&
    (value.offlineUntil === null || typeof value.offlineUntil === "number") &&
    (value.lastManualCheckAt === null ||
      typeof value.lastManualCheckAt === "number")
  );
}

function isTxPayload(value: unknown): value is PlusTxPayload {
  if (!isRecord(value) || value.v !== 1) return false;
  return (
    typeof value.state === "string" &&
    typeof value.verifier === "string" &&
    typeof value.origin === "string" &&
    typeof value.createdAt === "number"
  );
}
