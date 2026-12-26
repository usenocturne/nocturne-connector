import { describe, expect, test } from "bun:test";
import { SpotifyOperationHash } from "../config";
import { SpotifyDatabaseStorage } from "./spotify-database";
import { NotAuthenticatedError, SpotifyService } from "./spotify-service";

interface PathfinderCall {
  operationName: string;
  hash: string;
  variables: Record<string, unknown>;
}

function serviceWithRecordedPathfinder(calls: PathfinderCall[]): SpotifyService {
  const service = new SpotifyService(new SpotifyDatabaseStorage(), () => "nocturne-user");
  service.performPathfinderRequest = async (operationName, hash, variables) => {
    calls.push({ operationName, hash, variables });
    if (operationName === "areEntitiesInLibrary") {
      return { data: { lookup: [{ data: { saved: true } }] } };
    }
    return {};
  };
  return service;
}

describe("Spotify library routing", () => {
  const library = { data: { me: { libraryV3: { items: ["one", "two"].map(id => ({
    item: { data: { __typename: "Playlist", uri: `spotify:playlist:${id}`, name: id } },
  })) } } } };

  for (const pending of ["libraryV3", "fetchPlaylist"]) {
    test(`drops a late ${pending} after sign-out and stops requesting track counts`, async () => {
      let owner: string | null = "A";
      const service = new SpotifyService(new SpotifyDatabaseStorage(), () => owner);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const calls: string[] = [];
      service.performPathfinderRequest = async (operation) => {
        calls.push(operation);
        if (operation === pending) {
          started.resolve();
          await release.promise;
        }
        return operation === "libraryV3" ? library : {};
      };
      const page = service.handleGetUserPlaylists();
      await started.promise;
      owner = null;
      await service.checkAuthStatus();
      owner = pending === "libraryV3" ? "B" : "A";
      release.resolve();
      await expect(page).rejects.toBeInstanceOf(NotAuthenticatedError);
      expect(calls).toEqual(pending === "libraryV3" ? ["libraryV3"] : ["libraryV3", "fetchPlaylist"]);
    });
  }

  test("a failed count still allows the current user's page", async () => {
    const service = new SpotifyService(new SpotifyDatabaseStorage(), () => "A");
    service.performPathfinderRequest = async (operation) => {
      if (operation === "libraryV3") return library;
      throw new Error("offline");
    };
    const page = await service.handleGetUserPlaylists();
    expect(page.items.map((item: { id: string }) => item.id)).toEqual(["one", "two"]);
  });

  test("keeps ordinary track saves and removals on Pathfinder", async () => {
    const calls: PathfinderCall[] = [];
    const service = serviceWithRecordedPathfinder(calls);

    await service.handleSaveTracks({ ids: ["track-id", "spotify:track:track-uri"] });
    await service.handleRemoveTracks({ ids: ["track-id", "spotify:track:track-uri"] });

    expect(calls).toEqual([
      {
        operationName: "addToLibrary",
        hash: SpotifyOperationHash.addToLibrary,
        variables: {
          libraryItemUris: ["spotify:track:track-id", "spotify:track:track-uri"],
        },
      },
      {
        operationName: "removeFromLibrary",
        hash: SpotifyOperationHash.removeFromLibrary,
        variables: {
          libraryItemUris: ["spotify:track:track-id", "spotify:track:track-uri"],
        },
      },
    ]);
  });

  test("keeps local-file contains checks on the existing Pathfinder query", async () => {
    const calls: PathfinderCall[] = [];
    const service = serviceWithRecordedPathfinder(calls);
    const uri = "spotify:local:Artist:Album:Track:180";

    await expect(service.handleCheckSavedTracks({ ids: [uri] })).resolves.toEqual([true]);
    expect(calls).toEqual([
      {
        operationName: "areEntitiesInLibrary",
        hash: SpotifyOperationHash.areEntitiesInLibrary,
        variables: { uris: [uri] },
      },
    ]);
  });
});

test("top tracks unwrap Pathfinder data and seed the radio mix", async () => {
  const service = serviceWithRecordedPathfinder([]);
  const uris: unknown[] = [];
  service.performPathfinderRequest = async (operation, _hash, variables) => {
    if (operation === "userTopContent") {
      return { data: { me: { profile: { topTracks: { totalCount: 3, items: [
        { data: { uri: "spotify:track:seed", name: "Seed", duration: { totalMilliseconds: 123 } } },
      ] } } } } };
    }
    uris.push(variables.uri);
    return { data: { seoRecommendedTrack: { items: [{ data: { uri: "spotify:track:next" } }] } } };
  };
  const page = await service.handleGetTopTracks({ limit: 1, offset: 2 });
  expect(page).toMatchObject({ total: 3, limit: 1, offset: 2 });
  expect(page.items[0]).toMatchObject({ id: "seed", name: "Seed", duration_ms: 123 });
  const mix = await service.handleGetRadioTopMix();
  expect(uris).toEqual(["spotify:track:seed"]);
  expect(mix.tracks[0].id).toBe("next");
});
