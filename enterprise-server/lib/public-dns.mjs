import { isIP } from "node:net";
import { isPublicIp } from "./subscriptions.mjs";

// Used only when the OS resolver supplies a proxy Fake-IP/private address.
// Query hostnames only; subscription URLs, keys and employee data are never sent.
export async function publicAddresses(host, { fetcher = fetch } = {}) {
  for (const endpoint of ["https://dns.google/resolve", "https://cloudflare-dns.com/dns-query"]) {
    const groups = await Promise.all([1, 28].map(async type => {
      try {
        const url = new URL(endpoint);
        url.search = new URLSearchParams({ name: host, type: String(type) });
        const response = await fetcher(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
        if (!response.ok) return [];
        const data = await response.json();
        if (data.Status !== 0 || !Array.isArray(data.Answer)) return [];
        return data.Answer.filter(row => row.type === type && isIP(row.data) === (type === 1 ? 4 : 6) && isPublicIp(row.data))
          .map(row => ({ address: row.data, family: type === 1 ? 4 : 6 }));
      } catch { return []; }
    }));
    const rows = [...new Map(groups.flat().map(row => [row.address, row])).values()];
    if (rows.length) return rows;
  }
  return [];
}
