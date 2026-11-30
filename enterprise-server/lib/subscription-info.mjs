// Provider-reported account totals. They are not employee gateway metering.
export function parseSubscriptionInfo(header, checkedAt = new Date().toISOString()) {
  const values = new Map(), duplicates = new Set();
  for (const part of String(header || "").slice(0, 8192).split(";")) {
    const match = /^\s*(upload|download|total|expire)\s*=\s*(.*?)\s*$/i.exec(part);
    if (!match) continue;
    const key = match[1].toLowerCase();
    if (values.has(key)) duplicates.add(key);
    values.set(key, match[2]);
  }
  const number = (key) => {
    const raw = values.get(key);
    if (duplicates.has(key) || !/^\d+$/.test(raw || "")) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : null;
  };
  const uploadBytes = number("upload"), downloadBytes = number("download"), totalBytes = number("total");
  let expires = number("expire");
  if (expires > 253402300799) expires = null;
  const sum = uploadBytes !== null && downloadBytes !== null ? uploadBytes + downloadBytes : null;
  const usedBytes = Number.isSafeInteger(sum) ? sum : null;
  return {
    source: "subscription-userinfo", checkedAt,
    available: [uploadBytes, downloadBytes, totalBytes, expires].some(v => v !== null),
    uploadBytes, downloadBytes, usedBytes, totalBytes,
    remainingBytes: totalBytes > 0 && usedBytes !== null ? Math.max(0, totalBytes - usedBytes) : null,
    unlimited: totalBytes === 0,
    expiresAt: expires > 0 ? new Date(expires * 1000).toISOString() : null,
    noExpiry: expires === 0,
  };
}
