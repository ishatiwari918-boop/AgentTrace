import { createHash, randomBytes } from "node:crypto";

export function newApiKey() {
  const key = "at_" + randomBytes(24).toString("hex");
  return {
    key,
    hash: createHash("sha256").update(key).digest("hex"),
    prefix: key.slice(0, 7),
  };
}