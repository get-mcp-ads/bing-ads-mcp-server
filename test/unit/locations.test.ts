import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkLocationFileUrl, csvLine, searchLocations } from "../../src/locations.js";

afterEach(() => vi.unstubAllGlobals());

// The file as the Geographical Location Codes guide describes version 2.0: these
// columns, display names joined by | from most to least specific, any row order
// and columns that may be added. Every ID here is an invented fixture.
const GEO_CSV = [
  "Location Id,Bing Display Name,Location Type,Replaces,Status,AdWords Location Id,Some Future Column",
  "190,Paris|Ile-de-France|France,City,,Active,11,x",
  "66,France,Country,,Active,12,x",
  "190000,United States,Country,,Active,13,x",
  "1001,Ile-de-France|France,State,,Active,14,x",
  "1002,Lyon|Auvergne-Rhone-Alpes|France,City,,Active,15,x",
  "1003,75011|Paris|Ile-de-France|France,PostalCode,,Active,16,x",
  "1004,75011|Paris|Ile-de-France|France,PostalCode,,Deprecated,,x",
  "2001,California|United States,State,,Active,17,x",
  "2002,Springfield|Missouri|United States,City,,Active,18,x",
  "2003,Springfield|Massachusetts|United States,City,,Active,19,x",
  "\"2004\",\"Saint-Denis|Ile-de-France|France\",City,,Active,,x",
  "3001,\"Korea\",Country,,Active,20,x",
].join("\r\n") + "\r\n";
const URL_OK = "https://geostore.blob.core.windows.net/geolocationscsv/2.0/GeoLocations.csv?sig=x";
const serve = (body: BodyInit) => { const f = vi.fn(async () => new Response(body)); vi.stubGlobal("fetch", f); return f; };

describe("Microsoft location file", () => {
  it("reads the gzip file by its column names and keeps the Active rows asked for", async () => {
    const f = serve(gzipSync(GEO_CSV));
    const r = await searchLocations(URL_OK, ["FR", "US", "KR", "DE"], [
      { kind: "region", name: "Île-de-France", countryCode: "FR" }, { kind: "city", name: "Lyon", countryCode: "FR" }, { kind: "postal_code", name: "75011", countryCode: "FR" },
      { kind: "city", name: "Springfield", countryCode: "US" }, { kind: "city", name: "Springfield, Missouri", countryCode: "US" }, { kind: "city", name: "Saint Denis", countryCode: "FR" },
      { kind: "city", name: "Lyon", countryCode: "US" },
    ]);
    expect(r.countries).toEqual([
      { countryCode: "FR", candidates: [{ locationId: "66", displayName: "France", type: "Country" }] },
      { countryCode: "US", candidates: [{ locationId: "190000", displayName: "United States", type: "Country" }] },
      // Microsoft's own name for KR ("Korea"), not the one Intl gives.
      { countryCode: "KR", candidates: [{ locationId: "3001", displayName: "Korea", type: "Country" }] },
      { countryCode: "DE", candidates: [] },
    ]);
    expect(r.places.map(p => [p.name, p.countryCode, p.candidates.map(c => c.locationId)])).toEqual([
      ["Île-de-France", "FR", ["1001"]], ["Lyon", "FR", ["1002"]], ["75011", "FR", ["1003"]],
      ["Springfield", "US", ["2002", "2003"]], ["Springfield, Missouri", "US", ["2002"]], ["Saint Denis", "FR", ["2004"]], ["Lyon", "US", []],
    ]);
    expect(f.mock.calls[0]![1]).toMatchObject({ redirect: "error" });
  });

  it("reads a plain file too, and refuses another host or a file without its columns", async () => {
    serve(GEO_CSV);
    expect((await searchLocations(URL_OK, ["FR"], [])).countries[0]!.candidates).toHaveLength(1);
    for (const u of ["http://geostore.blob.core.windows.net/x", "https://evil.example/x", "https://a.blob.core.windows.net.evil.example/x", "https://u:p@a.blob.core.windows.net/x", "https://a.blob.core.windows.net:8443/x", 42]) {
      expect(() => checkLocationFileUrl(u)).toThrow(/unexpected/);
    }
    serve(gzipSync("Id,Name\n1,France\n"));
    await expect(searchLocations(URL_OK, ["FR"], [])).rejects.toThrow(/expected columns/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 403 })));
    await expect(searchLocations(URL_OK, ["FR"], [])).rejects.toThrow(/HTTP 403/);
    expect(csvLine('1,"a, ""b""",c')).toEqual(["1", 'a, "b"', "c"]);
  });
});
