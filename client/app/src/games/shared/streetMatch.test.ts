import { describe, expect, it } from "vitest";
import {
  formatCoordLabel,
  formatPhotonLabel,
  mapillaryCoverageTileUrl,
  searchStockLocations,
  type StockLocationItem,
} from "./streetMatch";

const SAMPLE_STOCK: StockLocationItem[] = [
  {
    id: "stock:shibuya-crossing",
    placeLabel: "Shibuya Crossing, Tokyo, Japan",
    caption: "Neon billboards over crosswalk stripes",
    lat: 35.6595,
    lng: 139.7004,
    scene: "neon_crossing",
    tags: ["tokyo", "japan", "neon", "busy"],
    steps: [{ label: "Center", caption: "Bright lights", headingOffset: 0 }],
  },
  {
    id: "stock:boring-oregon",
    placeLabel: "Boring, Oregon, USA",
    caption: "Unremarkable two-lane road",
    lat: 45.4301,
    lng: -122.3737,
    scene: "suburban_sign",
    tags: ["boring", "oregon", "average"],
    steps: [{ label: "Sign", caption: "Town sign", headingOffset: 0 }],
  },
];

describe("streetMatch shared helpers", () => {
  it("formats coordinates cleanly", () => {
    expect(formatCoordLabel(35.6595, 139.7004)).toBe("35.660°N, 139.700°E");
    expect(formatCoordLabel(-33.8568, -118.4973)).toBe("33.857°S, 118.497°W");
  });

  it("formats and deduplicates Photon properties into a readable place label", () => {
    expect(
      formatPhotonLabel({ name: "Tokyo", city: "Tokyo", state: "Tokyo", country: "Japan" }),
    ).toBe("Tokyo, Japan");
    expect(
      formatPhotonLabel({ name: "Eiffel Tower", city: "Paris", country: "France" }),
    ).toBe("Eiffel Tower, Paris, France");
    expect(formatPhotonLabel(null)).toBe("");
  });

  it("builds a properly encoded Mapillary coverage tile URL", () => {
    const url = mapillaryCoverageTileUrl("MLY|12345|abc");
    expect(url).toContain("https://tiles.mapillary.com/maps/vtp/mly1_public/2/{z}/{x}/{y}?access_token=");
    expect(url).toContain("MLY%7C12345%7Cabc");
  });

  it("searches stock locations by place name or tag", () => {
    expect(searchStockLocations("tokyo", SAMPLE_STOCK)[0]?.stockLocation?.id).toBe("stock:shibuya-crossing");
    expect(searchStockLocations("average", SAMPLE_STOCK)[0]?.stockLocation?.id).toBe("stock:boring-oregon");
    expect(searchStockLocations("nonexistent-xyz", SAMPLE_STOCK)).toHaveLength(0);
  });
});
