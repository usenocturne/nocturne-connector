import { useEffect, useRef, useState, useCallback } from "react";
import { get, post } from "../api";
import { useEvent } from "../hooks/useWebSocket";
import type { SpotifyAuthState } from "../../server/services/spotify-service";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Music, ExternalLink, Loader2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useConnectorPlatform } from "../hooks/useConnectorPlatform";

interface SpotifyAuthProps {
  onLinked?: () => void;
  onSkipped?: () => void;
}

interface SpotifyStatusResponse {
  authState: SpotifyAuthState;
}

export function SpotifyAuth({ onLinked, onSkipped }: SpotifyAuthProps = {}) {
  const { isWindows } = useConnectorPlatform();
  const [authState, setAuthState] = useState<SpotifyAuthState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [skipConfirmOpen, setSkipConfirmOpen] = useState(false);
  const revision = useRef(0);
  const pendingStart = useRef<number | null>(null);
  const lastStatus = useRef<SpotifyAuthState["status"] | null>(null);

  const applyStatus = useCallback((state: SpotifyAuthState) => {
    revision.current++;
    if (pendingStart.current !== null && state.status !== "loading") {
      pendingStart.current = null;
      setLoading(false);
      if (state.status === "polling" && state.verificationUri) {
        const url = state.verificationUri + (state.userCode ? `?code=${state.userCode}` : "");
        window.open(url, "_blank");
      }
    }
    if (lastStatus.current === "loading" && (state.status === "idle" || state.status === "skipped")) {
      setError("Could not link Spotify. Please try again.");
    } else if (state.status === "loading" || state.status === "linked") {
      setError(null);
    }
    lastStatus.current = state.status;
    setAuthState(state);
    setRefreshError(null);
  }, []);

  const refresh = useCallback(async () => {
    const request = ++revision.current;
    try {
      const data = await get<SpotifyStatusResponse>("/api/spotify/status");
      if (request === revision.current) applyStatus(data.authState);
    } catch (error) {
      if (request === revision.current) {
        setRefreshError(error instanceof Error ? error.message : String(error));
      }
    }
  }, [applyStatus]);

  useEffect(() => {
    void refresh();
    return () => {
      revision.current++;
      pendingStart.current = null;
    };
  }, [refresh]);

  useEvent("spotify.auth.status", applyStatus);
  useEvent("ws.reconnected", refresh);

  const prevStatusRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const status = authState?.status;
    if (
      onLinked &&
      status === "linked" &&
      prevStatusRef.current !== undefined &&
      prevStatusRef.current !== "linked"
    ) {
      onLinked();
    }
    prevStatusRef.current = status;
  }, [authState?.status, onLinked]);

  const startAuth = async () => {
    const request = ++revision.current;
    pendingStart.current = request;
    setLoading(true);
    setError(null);
    try {
      const data = await post<SpotifyStatusResponse>("/api/spotify/authorize");
      if (pendingStart.current === request) applyStatus(data.authState);
    } catch (err) {
      if (pendingStart.current === request) {
        pendingStart.current = null;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    }
  };

  const cancel = async () => {
    await post("/api/spotify/cancel");
    refresh();
  };

  const disconnect = async () => {
    await post("/api/spotify/disconnect");
    refresh();
  };

  const skip = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await post<SpotifyStatusResponse>("/api/spotify/skip");
      applyStatus(data.authState);
      setSkipConfirmOpen(false);
      onSkipped?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div>
      <div className="mb-10">
        <h2 className="text-3xl font-semibold tracking-tight text-fg">
          Spotify
        </h2>
        <p className="mt-2 text-secondary">
          Link your Spotify account to control playback on your Car Thing.
        </p>
      </div>

      {authState?.status === "linked" && (
        <Card>
          <CardContent>
            <div className="flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-4">
                <div className="flex size-12 items-center justify-center rounded-xl bg-success/10">
                  <Music className="size-6 text-success" />
                </div>
                <div>
                  <p className="text-lg font-medium text-fg">Connected to Spotify</p>
                  <p className="text-sm text-secondary">{authState.displayName ?? "Spotify User"}</p>
                </div>
              </div>
              <Button variant="outline" size="sm" onClick={disconnect}>
                Disconnect
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {authState?.status === "polling" && (
        <Card>
          <CardContent>
            <div className="flex flex-col items-center py-6 text-center">
              <h3 className="mb-4 text-lg font-medium text-fg">Waiting for Spotify Authorization</h3>
              <p className="mb-2 text-sm text-secondary">
                A browser tab should have opened automatically.
              </p>
              <p className="mb-6 text-sm text-secondary">
                If not,{" "}
                <a
                  href={`${authState.verificationUri}?code=${authState.userCode}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-accent transition hover:text-accent/80"
                >
                  open Spotify authorization
                  <ExternalLink className="size-3" />
                </a>
              </p>
              <div className="mb-6 flex items-center gap-2 text-xs text-muted">
                <div className="size-1.5 animate-pulse rounded-full bg-accent" />
                Waiting for authorization...
              </div>
              <Button variant="outline" size="sm" onClick={cancel}>Cancel</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {authState?.status === "loading" && (
        <Card>
          <CardContent>
            <div className="flex items-center justify-center gap-3 py-8">
              <Loader2 className="size-5 animate-spin text-muted" />
              <p className="text-secondary">Linking Spotify...</p>
            </div>
          </CardContent>
        </Card>
      )}

      {(!authState ||
        authState.status === "idle" ||
        (!isWindows && authState.status === "skipped")) && (
        <Card>
          <CardContent>
            <div className="flex flex-col items-center py-8 text-center">
              <div className="mb-4 flex size-14 items-center justify-center rounded-2xl bg-success/10">
                <Music className="size-7 text-success" />
              </div>
              <h3 className="text-lg font-medium text-fg">Link your Spotify account</h3>
              <p className="mt-1.5 mb-6 max-w-sm text-sm text-secondary">
                Connect your Spotify account to enable playback control on your Car Thing.
              </p>
              <Button
                className="bg-success text-bg hover:bg-success/90"
                size="lg"
                onClick={startAuth}
                disabled={loading}
              >
                {loading ? "Starting..." : "Link Spotify"}
              </Button>
              {isWindows && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setSkipConfirmOpen(true)}
                  disabled={loading}
                  className="mt-3 text-muted"
                >
                  Skip for now
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {isWindows && authState?.status === "skipped" && (
        <Card>
          <CardContent>
            <div className="flex flex-col items-center py-8 text-center">
              <div className="mb-4 flex size-14 items-center justify-center rounded-2xl bg-hover">
                <Music className="size-7 text-muted" />
              </div>
              <h3 className="text-lg font-medium text-fg">Spotify is skipped</h3>
              <p className="mb-6 mt-1.5 max-w-sm text-sm text-secondary">
                Nocturne shows media playing on this Windows PC. Link Spotify to unlock your library, playlists, and playback on the Car Thing.
              </p>
              <Button
                className="bg-success text-bg hover:bg-success/90"
                size="lg"
                onClick={startAuth}
                disabled={loading}
              >
                {loading ? "Starting..." : "Link Spotify"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {(error || refreshError) && <p role="alert" className="mt-4 text-sm text-destructive">{error || refreshError}</p>}

      {isWindows && <AlertDialog open={skipConfirmOpen} onOpenChange={setSkipConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Skip Spotify?</AlertDialogTitle>
            <AlertDialogDescription>
              Nocturne will only show media playing on this Windows PC. Spotify features like your library and playlists won't be available on the Car Thing. You can link Spotify at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={loading}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={loading}
              onClick={(event) => {
                event.preventDefault();
                void skip();
              }}
            >
              {loading ? "Skipping..." : "Skip"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
    </div>
  );
}
