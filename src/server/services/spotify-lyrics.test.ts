import { describe, expect, spyOn, test } from "bun:test";
import { SpotifyDatabaseStorage } from "./spotify-database";
import {
  buildLrcLibUrl,
  LRCLIB_USER_AGENT,
  SpotifyService,
  normalizeLyricsRequest,
  shouldUseSpotifyColorLyrics,
} from "./spotify-service";

describe("Spotify lyrics lookup", () => {
  test("builds LRCLIB requests with only title and artist", () => {
    const url = new URL(buildLrcLibUrl("Song & Dance", "Artist"));

    expect(url.searchParams.get("track_name")).toBe("Song & Dance");
    expect(url.searchParams.get("artist_name")).toBe("Artist");
    expect([...url.searchParams.keys()].sort()).toEqual([
      "artist_name",
      "track_name",
    ]);
  });

  test("uses a conventional unbranded browser user agent", () => {
    expect(LRCLIB_USER_AGENT.startsWith("Mozilla/5.0 ")).toBe(true);
    expect(LRCLIB_USER_AGENT.toLowerCase()).not.toContain("nocturne");
  });

  test("bypasses Spotify lyrics for metadata-only and local-file requests", () => {
    expect(shouldUseSpotifyColorLyrics(undefined)).toBe(false);
    expect(shouldUseSpotifyColorLyrics("   ")).toBe(false);
    expect(shouldUseSpotifyColorLyrics("spotify:local:Artist:Album:Song:200")).toBe(false);
    expect(shouldUseSpotifyColorLyrics("SPOTIFY:LOCAL:Artist:Album:Song:200")).toBe(false);
    expect(shouldUseSpotifyColorLyrics("spotify:track:abc123")).toBe(true);
    expect(shouldUseSpotifyColorLyrics("abc123")).toBe(true);
  });

  test("accepts legacy request aliases without forwarding album or duration", () => {
    expect(normalizeLyricsRequest({
      contentId: " spotify:track:abc123 ",
      trackName: " Song & Dance ",
      artistName: " Artist ",
      albumName: "Ignored Album",
      durationMs: 203_250,
    })).toEqual({
      contentId: "spotify:track:abc123",
      trackName: "Song & Dance",
      artistName: "Artist",
    });
  });
});

test("the color lyrics endpoint receives just the track id for Spotify URIs", async () => {
  const service = new SpotifyService(new SpotifyDatabaseStorage(), () => "fixture");
  service.getValidAccessToken = async () => "token";
  const request = spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 404 }));
  try {
    await service.handleGetLyrics({ content_id: "spotify:track:abc123" });
    expect(new URL(String(request.mock.calls[0][0])).pathname).toBe("/color-lyrics/v2/track/abc123");
  } finally {
    request.mockRestore();
  }
});

test("LRCLIB keeps centisecond and millisecond timestamps in the same response", async () => {
  const service = new SpotifyService(new SpotifyDatabaseStorage(), () => null, undefined, false);
  const request = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
    syncedLyrics: "[00:12.345] first\n[01:02.04] second\n[01:03.007] third",
  }));
  try {
    const { lyrics } = await service.handleGetLyrics({ track_name: "Fixture", artist_name: "Artist" });
    expect(lyrics.syncType).toBe("LINE_SYNCED");
    expect(lyrics.lines).toEqual([
      { words: "first", startTimeMs: "12345", endTimeMs: "0" },
      { words: "second", startTimeMs: "62040", endTimeMs: "0" },
      { words: "third", startTimeMs: "63007", endTimeMs: "0" },
    ]);
  } finally {
    request.mockRestore();
  }
});
