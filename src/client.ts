import type { FetchFunction } from '@nuclearplayer/plugin-sdk';

import {
  ARTIST_CACHE_TTL_MS,
  MONOCHROME_API_URL,
  MONOCHROME_V2_API_URL,
} from './config';
import { PlaybackSession } from './playback-session';
import type {
  MonochromeArtist,
  MonochromeArtistSearchResponse,
  MonochromeRelease,
  MonochromeReleaseSearchResponse,
  MonochromeTrackSearchResponse,
} from './types';

const DEFAULT_SEARCH_LIMIT = 25;
const REQUEST_TIMEOUT_MS = 20_000;

type CacheEntry<T> = {
  data: T;
  fetchedAt: number;
};

export class MonochromeClient {
  #artistCache = new Map<string, CacheEntry<MonochromeArtist>>();
  #playbackSession: PlaybackSession;

  constructor(private readonly fetch: FetchFunction) {
    this.#playbackSession = new PlaybackSession(this.fetch, (promise, label) =>
      this.#withTimeout(promise, label),
    );
  }

  async #withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(`${label} timed out after ${REQUEST_TIMEOUT_MS}ms`),
              ),
            REQUEST_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async #request<T>(path: string, params: Record<string, string> = {}) {
    const query = new URLSearchParams(params).toString();
    const url = `${MONOCHROME_API_URL}${path}${query ? `?${query}` : ''}`;

    // One retry on transient gateway errors; the timeout bounds each attempt
    // because the host fetch offers no cancellation of its own.
    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response;
      try {
        response = await this.#withTimeout(
          this.fetch(url),
          `Monochrome ${path}`,
        );
      } catch (error) {
        if (attempt === 0) {
          continue;
        }
        throw error;
      }
      if (response.ok) {
        return response.json() as Promise<T>;
      }
      const retryable =
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504;
      if (!retryable || attempt === 1) {
        throw new Error(`Monochrome API error: ${response.status} for ${path}`);
      }
    }
    throw new Error(`Monochrome API error for ${path}`);
  }

  async #search<T>(
    category: string,
    query: string,
    limit = DEFAULT_SEARCH_LIMIT,
  ) {
    return this.#request<T>(`/search/${category}`, {
      q: query,
      limit: String(limit),
    });
  }

  searchTracks(query: string, limit?: number) {
    return this.#search<MonochromeTrackSearchResponse>('tracks', query, limit);
  }

  searchArtists(query: string, limit?: number) {
    return this.#search<MonochromeArtistSearchResponse>(
      'artists',
      query,
      limit,
    );
  }

  searchReleases(query: string, limit?: number) {
    return this.#search<MonochromeReleaseSearchResponse>(
      'releases',
      query,
      limit,
    );
  }

  getRelease(releaseId: string) {
    return this.#request<MonochromeRelease>(`/releases/${releaseId}`);
  }

  async getArtist(artistId: string) {
    const cached = this.#artistCache.get(artistId);
    if (cached && Date.now() - cached.fetchedAt < ARTIST_CACHE_TTL_MS) {
      return cached.data;
    }

    const data = await this.#request<MonochromeArtist>(`/artists/${artistId}`);
    this.#artistCache.set(artistId, { data, fetchedAt: Date.now() });
    return data;
  }

  async listenUrl(trackId: string): Promise<string> {
    const session = await this.#playbackSession.ensureSession();
    if (!session) {
      // No session record at all (check failed/cancelled and suppression is
      // active): throwing here keeps core from caching a session-less URL
      // as this candidate's resolved stream.
      throw new Error(
        'Monochrome playback check failed; try again in a moment',
      );
    }
    const url = `${MONOCHROME_V2_API_URL}/listen/${encodeURIComponent(trackId)}?q=lossless`;
    return this.#playbackSession.withSession(url);
  }
}
