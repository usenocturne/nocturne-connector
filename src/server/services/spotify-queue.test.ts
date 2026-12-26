import { expect, spyOn, test } from "bun:test";
import { SpotifyDatabaseStorage } from "./spotify-database";
import { SpotifyService } from "./spotify-service";

test("queue preserves repeated UIDs and artist credits, preferring a preview over 300 px artwork", async () => {
  const service = new SpotifyService(new SpotifyDatabaseStorage(), () => "listener");
  service.getValidAccessToken = async () => "test";
  const uri = "spotify:track:1";
  const cover = { url: "https://i.scdn.co/image/cover", height: 300 };
  const preview = { url: "https://i.scdn.co/image/preview", height: 64 };
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    player_state: { next_tracks: [
      { uri, uid: "first" }, { uri, uid: "second" }, { uri: "spotify:track:2", uid: "third" },
    ] },
  }));
  try {
    service.performPathfinderRequest = async (_, __, variables) => ({
      data: { trackUnion: {
        name: "Song",
        ...(variables.uri === uri ? { artists: { items: [
          { uri: "spotify:artist:one", profile: { name: "One" } },
          { profile: { name: "" } },
          { profile: { name: "Two" } },
        ] } } : {
          firstArtist: { items: [{ uri: "spotify:artist:one", profile: { name: "One" } }] },
          otherArtists: { items: [{ profile: { name: "Two" } }] },
        }),
        albumOfTrack: { coverArt: { sources: variables.uri === uri ? [cover] : [cover, preview] } },
      } },
    });
    const entry = { uri, name: "Song", artist_uri: "spotify:artist:one", artist_name: "One, Two" };
    const result = await service.handleGetQueue();
    expect(result.queue).toMatchObject([
      { ...entry, uid: "first", image_url: cover.url },
      { ...entry, uid: "second", image_url: cover.url },
      { ...entry, uid: "third", uri: "spotify:track:2", image_url: preview.url },
    ]);
  } finally {
    fetchSpy.mockRestore();
  }
});
