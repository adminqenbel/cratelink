export function clientIpFrom(headers: Headers): string {
  const ip = process.env.TRUST_CLOUDFLARE_IP === "1"
    ? headers.get("cf-connecting-ip")
    : process.env.VERCEL === "1" ? headers.get("x-vercel-forwarded-for") : null;
  if (!ip) return "unknown";
  const address = ip.trim();
  return isIP(address) ? address : "unknown";
}
import { isIP } from "node:net";
