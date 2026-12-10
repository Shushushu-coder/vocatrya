import { describe, expect, it, vi } from "vitest";
import dns from "./patrol-dns.cjs";

const fake = { address: "198.18.0.60", family: 4 };
const publicIp = { address: "59.37.130.26", family: 4 };
const privateIp = { address: "192.168.1.1", family: 4 };
const blocked = ip => [fake.address, privateIp.address].includes(ip);

describe("patrol DNS fallback", () => {
  it.each([[publicIp], [fake, privateIp]])("preserves native answers without sending a public query", async (...args) => {
    const records = args;
    const query = vi.fn();
    const result = await dns.resolvePatrolHost("jobs.example.com", async () => records, blocked, undefined, query);
    expect(result).toEqual(records);
    expect(query).not.toHaveBeenCalled();
  });

  it("replaces a mixed benchmark and public answer with the validated lookup candidates", async () => {
    const query = vi.fn(async (_host, type) => type === "A" ? [publicIp] : []);
    const records = await dns.resolvePatrolHost("jobs.example.com", async () => [fake, publicIp], blocked, undefined, query);
    expect(query).toHaveBeenCalledTimes(2);
    expect(records).toEqual([publicIp]);
  });
});
