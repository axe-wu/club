import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerClients } from "../settings/providerDriverMeta";
import { resolveProviderInstanceAcpRegistryIconUrl } from "./ProviderInstanceIcon";

function parseViewBox(viewBox: string): { x: number; y: number; width: number; height: number } {
  const parts = viewBox.trim().split(/\s+/).map(Number);
  if (parts.length !== 4 || parts.some((value) => !Number.isFinite(value))) {
    throw new Error(`Invalid viewBox: ${viewBox}`);
  }
  return { x: parts[0]!, y: parts[1]!, width: parts[2]!, height: parts[3]! };
}

describe("resolveProviderInstanceAcpRegistryIconUrl", () => {
  it("uses allowlisted catalog metadata and rejects untrusted overrides", () => {
    expect(
      resolveProviderInstanceAcpRegistryIconUrl({
        driverKind: ProviderDriverKind.make("acpRegistry"),
        agentId: "kilo",
        iconUrl: "https://cdn.agentclientprotocol.com/registry/icons/kilo.svg",
      }),
    ).toBe("https://cdn.agentclientprotocol.com/registry/icons/kilo.svg");
    expect(
      resolveProviderInstanceAcpRegistryIconUrl({
        driverKind: ProviderDriverKind.make("acpRegistry"),
        agentId: "generic-agent",
        iconUrl: "https://example.com/not-official.svg",
      }),
    ).toBe("https://cdn.agentclientprotocol.com/registry/v1/latest/generic-agent.svg");
  });
});

describe("provider package icon optical framing", () => {
  it("frames solid rectilinear provider marks inside centered square viewBoxes with optical inset", () => {
    const expectedBounds = [
      {
        driverKind: ProviderDriverKind.make("pi"),
        glyphBox: { minX: 165.29, minY: 165.29, maxX: 634.72, maxY: 634.72 },
      },
      {
        driverKind: ProviderDriverKind.make("opencode"),
        glyphBox: { minX: 0, minY: 0, maxX: 32, maxY: 40 },
      },
      {
        driverKind: ProviderDriverKind.make("kiro"),
        glyphBox: { minX: 0, minY: 0, maxX: 1200, maxY: 1200 },
      },
    ];

    for (const { driverKind, glyphBox } of expectedBounds) {
      const icon = providerClients.get(driverKind)?.icon;
      expect(icon).toBeDefined();
      const vb = parseViewBox(icon!.viewBox);
      // Square viewBox so icon renders consistently inside square containers.
      expect(vb.width).toBe(vb.height);
      // Positive optical margin on all four sides (never edge-to-edge 100% solid block).
      expect(vb.x).toBeLessThan(glyphBox.minX);
      expect(vb.y).toBeLessThan(glyphBox.minY);
      expect(vb.x + vb.width).toBeGreaterThan(glyphBox.maxX);
      expect(vb.y + vb.height).toBeGreaterThan(glyphBox.maxY);
      // Centered within 0.1% tolerance.
      const glyphCenterX = (glyphBox.minX + glyphBox.maxX) / 2;
      const glyphCenterY = (glyphBox.minY + glyphBox.maxY) / 2;
      expect(Math.abs(vb.x + vb.width / 2 - glyphCenterX)).toBeLessThan(vb.width * 0.001);
      expect(Math.abs(vb.y + vb.height / 2 - glyphCenterY)).toBeLessThan(vb.height * 0.001);
    }
  });
});
