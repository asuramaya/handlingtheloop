// Catalog / discovery routes: search, the auto-mix "what plays next" feed, the TIDAL probe,
// ISRC features, acoustic identify, and playlist browse. Split verbatim out of the old switch.
import {
  type Env,
  type ExecutionContext,
  fetchPlaylist,
  getMyPlaylists,
  getWatchNext,
  getMusicRadio,
  isVideoId,
  json,
  readAuth,
  searchYouTube,
  sessionUser,
} from "../shared";
import { recommendNext } from "../../server/recommend";
import { featuresByIsrc } from "../../server/features";
import { getValidToken } from "../../server/connections";
import { tidalProbe } from "../../server/tidalData";
import { makeProviderRadio } from "../../server/providerRadio";
import { tidalClientToken, tidalClientTokenDebug, tidalCreds } from "../../server/tidalAuth";
import {
  upsertAnalysis,
  THIRD_PARTY_ANALYSIS_VERSION,
  setAnalysisReference,
  getIsrcVideos,
  putIsrcVideos,
  getTrackId,
  saveIdentification,
  getCommunityTrack,
  deleteCommunityTrack,
  isTakenDown,
  videosForIsrc,
} from "../../server/db";
import { identifyTrack } from "../../server/identify/engine";
import { fingerprintCachedAudio } from "../../server/fingerprint";
import { allow, clientIp } from "../../server/security";

export async function handleCatalogRoutes(url: URL, req: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  switch (url.pathname) {
    case "/api/search": {
      const q = url.searchParams.get("q")?.trim();
      if (!q) return json(400, { error: "missing ?q=" });
      const limit = Number(url.searchParams.get("limit")) || 25;
      return json(200, { results: await searchYouTube(q, limit) });
    }
    case "/api/recommend": {
      // "What plays after this track" — the auto-mix / radio suggestion feed. Three tiers, best
      // first, each allowed to fail: TIDAL track radio → YouTube Music radio → watch-next spine.
      // See server/recommend.ts for why they are in that order.
      const v = url.searchParams.get("v");
      if (!isVideoId(v)) return json(400, { error: "missing or invalid ?v=" });
      const limit = Number(url.searchParams.get("limit")) || 30;
      const provider = url.searchParams.get("provider");
      const a = readAuth(req);
      // Tier A. A user's linked TIDAL token if there is one, else the app (client-credentials)
      // token — catalogue reads need no login. Resolutions are memoised in D1 permanently: an
      // ISRC names a specific recording forever, and the search-per-result this replaces was
      // costing up to two dozen subrequests on a single fill.
      const providerRadio = makeProviderRadio(
        { isrc: url.searchParams.get("isrc"), title: url.searchParams.get("title"), artist: url.searchParams.get("artist") },
        {
          token: async () => {
            const user = env.DB ? await sessionUser(req, env) : null;
            return (user ? await getValidToken(env, user.id, "tidal") : null) ?? (await tidalClientToken(tidalCreds(env)));
          },
          searchYouTube: (q, n) => searchYouTube(q, n),
          cache: env.DB
            ? {
                get: async (isrcs) =>
                  new Map(
                    (await getIsrcVideos(env.DB, isrcs)).map((r) => [r.isrc, { videoId: r.video_id, title: r.title ?? "", artist: r.artist ?? "" }]),
                  ),
                put: (rows) => putIsrcVideos(env.DB, rows),
              }
            : undefined,
        },
      );
      const candidates = await recommendNext({ getWatchNext, getMusicRadio }, v, { provider, limit, providerRadio }, { token: a?.accessToken });
      return json(200, { candidates });
    }
    case "/api/tidal-probe": {
      // TEMP DIAGNOSTIC — verify TIDAL track-radio works with your live token.
      // Visit /api/tidal-probe?q=artist+title (or ?isrc=) while signed in + TIDAL linked.
      const isrc = url.searchParams.get("isrc");
      const q = url.searchParams.get("q");
      if (!isrc && !q) return json(400, { error: "pass ?q=artist+title or ?isrc=" });
      // Prefer a linked user token; else fall back to a client-credentials app
      // token (catalog reads need no login — just TIDAL_CLIENT_ID/SECRET).
      const user = await sessionUser(req, env);
      let token = user ? await getValidToken(env, user.id, "tidal") : null;
      let tokenKind = token ? "user" : "";
      if (!token) {
        token = await tidalClientToken(tidalCreds(env));
        tokenKind = token ? "client_credentials" : "";
      }
      if (!token) {
        // Surface WHY the app token failed (blank creds vs Tidal rejection + reason).
        const tokenDebug = await tidalClientTokenDebug(tidalCreds(env));
        return json(200, { hasToken: false, tokenDebug, hint: "see tokenDebug: hasCreds=false → fill .dev.vars; status 401 → bad id/secret; 400 → grant/scope not enabled for the app" });
      }
      return json(200, { hasToken: true, tokenKind, ...(await tidalProbe(token, { isrc, query: q })) });
    }
    case "/api/features": {
      // Key/BPM for a track by ISRC (free public DBs) — auto-mix candidate scoring.
      const isrc = url.searchParams.get("isrc");
      if (!isrc) return json(400, { error: "missing ?isrc=" });
      const f = await featuresByIsrc(isrc);
      // Cache to the shared dataset keyed by videoId when we know it. THIRD_PARTY_ANALYSIS_VERSION
      // (not an omitted version, which defaults to 1 and TIES with every default-version row under a
      // `>=` guard) — see the constant for what a tie was measured to do to such a row.
      // ★ ONLY FOR A PAIRING THE SERVER ALREADY KNOWS (2026-12-08). This is an anonymous GET, and the
      // caller names both the ISRC and the video: it could pin any recording's BPM/key onto any
      // video's row (and its `ref_*` reference, which the public export carries). The app only ever
      // asks for pairs the server made itself — TIDAL radio's ISRC→video memo, or a fingerprinted
      // identity — so the write is limited to those (`videosForIsrc`); anything else is answered
      // and not stored.
      const v = url.searchParams.get("v");
      if (f && (f.bpm != null || f.key != null) && v && isVideoId(v) && env.DB && (await videosForIsrc(env.DB, isrc).catch((): string[] => [])).includes(v)) {
        ctx.waitUntil(
          upsertAnalysis(env.DB, { videoId: v, bpm: f.bpm, key: f.key, version: THIRD_PARTY_ANALYSIS_VERSION })
            // Kept beside the row whoever owns the main fields: a measurement wins those, and the
            // database's answer stays as a labelled reference (setAnalysisReference).
            .then(() => setAnalysisReference(env.DB!, v, { bpm: f.bpm, key: f.key, source: "acousticbrainz" }))
            .catch(() => {}),
        );
      }
      return json(200, { features: f });
    }
    case "/api/identify": {
      // ★ MULTISOURCE IDENTITY (operator, 2026-11-17: "the identification engine needs to be made more
      // powerful ... multisource, which would also improve the user experience"). A video's recording
      // (ISRC + canonical artist / title) is decided by server/identify: the Chromaprint fingerprint
      // via AcoustID when the client sends one, AND catalogue searches (Deezer, TIDAL) corroborated
      // against MusicBrainz, from the upload's own title / channel / length. GLOBALLY CACHED in D1 per
      // video, so each source is asked at most once per track; rate-capped; fail-soft.
      //   • identified            → the identity, from cache.
      //   • not yet asked         → the catalogues first: a well-known upload is named WITHOUT the
      //                             client decoding audio. Only if that is not enough is a
      //                             fingerprint requested.
      //   • fingerprint arrives   → AcoustID joins the evidence (once per track).
      //   • an old "no match"     → from before the catalogues were asked: asked once now.
      if (req.method !== "POST") return json(405, { error: "POST only" });
      const b = (await req.json().catch(() => ({}))) as { videoId?: string; fingerprint?: string; duration?: number };
      if (!isVideoId(b.videoId ?? null)) return json(400, { error: "bad videoId" });
      const videoId = b.videoId!;
      if (!env.DB) return json(200, { identity: null });
      const asIdentity = (r: { isrc: string | null; mbid: string | null; artist: string | null; title: string | null } | null) =>
        r?.isrc || (r?.artist && r?.title) ? { isrc: r.isrc, mbid: r.mbid, artist: r.artist, title: r.title } : null;
      const cached = await getTrackId(env.DB, videoId).catch(() => null);
      if (cached?.isrc || cached?.source === "manual" || cached?.source === "original" || cached?.source === "mix") {
        return json(200, { identity: asIdentity(cached), cached: true, needsFingerprint: false });
      }
      // AcoustID named it (canonical artist / title) but MusicBrainz had no ISRC for that recording:
      // those canonical names are the best possible search hint, so the catalogues are asked once.
      if (cached?.source === "acoustid") {
        if (cached.checked_at || !(await allow(env.RL_WRITE, `ident:${clientIp(req)}`)) || !(await allow(env.RL_ACOUSTID, "acoustid")))
          return json(200, { identity: asIdentity(cached), cached: true, needsFingerprint: false });
        const creds = tidalCreds(env);
        const r = await identifyTrack(
          { title: `${cached.artist ?? ""} - ${cached.title ?? ""}`, channel: cached.artist, duration: (await getCommunityTrack(env.DB, videoId).catch(() => null))?.duration || null },
          { tidalToken: creds ? await tidalClientToken(creds).catch(() => null) : null },
        );
        await saveIdentification(env.DB, videoId, r).catch(() => {});
        return json(200, { identity: asIdentity(await getTrackId(env.DB, videoId).catch(() => cached)), cached: false, needsFingerprint: false });
      }
      // ★ THE FINGERPRINT IS THE SERVER'S OWN (2026-12-09, server/fingerprint). `b.fingerprint` is
      // ignored: the client's was never tied to this video. The server decodes its cached copy in R2;
      // with no usable copy yet, the catalogues decide alone and a later call (once the copy exists)
      // gives the fingerprint its turn. The client is never asked for one again (needsFingerprint
      // false), which also spares phones a decode.
      const fpTried = (cached?.method ?? "").includes("acoustid") || cached?.source === "none" && !cached?.method;
      const catalogTried = !!cached?.checked_at;
      const canFingerprint = !!env.ACOUSTID_API_KEY && !fpTried;
      if (catalogTried && !canFingerprint) return json(200, { identity: null, cached: true, needsFingerprint: false });
      // One global budget for outbound identification (AcoustID's free tier and MusicBrainz's 1/s) —
      // and, before it, a PER-IP cap (2026-12-07): this route is anonymous, and one client could
      // otherwise spend the whole shared budget and starve every other device's identification.
      if (!(await allow(env.RL_WRITE, `ident:${clientIp(req)}`))) return json(200, { identity: null, throttled: true });
      if (!(await allow(env.RL_ACOUSTID, "acoustid"))) return json(200, { identity: null, throttled: true });
      const serverFp = canFingerprint ? await fingerprintCachedAudio(env.AUDIO, videoId) : null;
      // Catalogues already asked and still no copy to fingerprint: nothing new to try yet.
      if (catalogTried && !serverFp) return json(200, { identity: null, cached: true, needsFingerprint: false });
      const row = await getCommunityTrack(env.DB, videoId).catch(() => null);
      const creds = tidalCreds(env);
      const result = await identifyTrack(
        { title: row?.title ?? null, channel: row?.artist ?? null, duration: row?.duration || b.duration || null, fingerprint: serverFp },
        { acoustidKey: serverFp ? env.ACOUSTID_API_KEY : null, tidalToken: creds ? await tidalClientToken(creds).catch(() => null) : null },
      );
      await saveIdentification(env.DB, videoId, result).catch(() => {});
      const saved = await getTrackId(env.DB, videoId).catch(() => null);
      // Stay-down: this upload turns out to carry a recording that was taken down — deleted from the
      // catalogue and R2. Every piece of evidence here is now the server's own (its fingerprint of its
      // own copy, catalogues it searched with the stored title), so the verdict itself is enough. From
      // 2026-12-07 to 12-09 a fingerprint-only match was NOT enough, because the fingerprint was the
      // client's; `corroboratedIsrc` (server/identify/engine.ts) still names what catalogues agreed.
      const decided = result.verdict.decision === "isrc" ? (result.verdict.chosen?.isrc ?? null) : null;
      if (saved?.isrc && decided === saved.isrc && (await isTakenDown(env.DB, videoId))) {
        ctx.waitUntil(
          Promise.all([deleteCommunityTrack(env.DB, videoId), env.AUDIO.delete(`a/${videoId}`), env.AUDIO.delete(`m/${videoId}`)]).catch(() => {}),
        );
      }
      return json(200, { identity: asIdentity(saved), via: result.verdict.chosen?.sources ?? [], needsFingerprint: false });
    }
    case "/api/playlist": {
      const raw = url.searchParams.get("list") ?? url.searchParams.get("url");
      if (!raw) return json(400, { error: "missing ?list=" });
      let listId = raw;
      if (/^https?:/.test(raw)) {
        try {
          listId = new URL(raw).searchParams.get("list") ?? raw;
        } catch {
          /* keep raw */
        }
      }
      const a = readAuth(req);
      return json(200, await fetchPlaylist(listId, { token: a?.accessToken }));
    }
    case "/api/me/playlists": {
      // The signed-in user's own playlists (private included). Browse is driven
      // by an OAuth token — required (the legacy cookie path was removed).
      const a = readAuth(req);
      if (!a?.accessToken) return json(401, { error: "connect YouTube first" });
      return json(200, { playlists: await getMyPlaylists({ token: a.accessToken }) });
    }
    default:
      return null;
  }
}
