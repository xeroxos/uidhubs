import { useState, useEffect, useCallback } from "react";
import { getUIDs, updateUIDs, deleteUID, appendUIDs, toggleSaved, clearAllUIDs, type UIDEntry } from "@/lib/storage";
import { fetchFBProfiles, trackEvent } from "@/lib/api";

const CHUNK_SIZE = 8;
const activeIds = new Set<string>();

export function useUIDs() {
  const [uids, setUids] = useState<UIDEntry[]>(getUIDs());

  useEffect(() => {
    const handleUpdate = () => {
      setUids(getUIDs());
    };
    window.addEventListener('uids-updated', handleUpdate);
    return () => window.removeEventListener('uids-updated', handleUpdate);
  }, []);

  const batchFetch = useCallback(async (requested: UIDEntry[]) => {
    const stored = getUIDs();
    const currentEntries = new Map(stored.map(entry => [entry.id, entry]));
    const hasPending = stored.some(entry => entry.status === "pending");
    const toFetch = [...new Set(requested.map(entry => entry.id))]
      .map(id => currentEntries.get(id))
      .filter((entry): entry is UIDEntry => !!entry && !activeIds.has(entry.id) &&
        (!hasPending || entry.status === "pending"));
    if (toFetch.length === 0) return;
    toFetch.forEach(entry => activeIds.add(entry.id));

    try {

      const pendingUpdates = toFetch.map(u => ({ id: u.id, status: 'pending' as const }));
      updateUIDs(pendingUpdates);

      for (let i = 0; i < toFetch.length; i += CHUNK_SIZE) {
        const chunk = toFetch.slice(i, i + CHUNK_SIZE);
        try {
          const res = await fetchFBProfiles(chunk.map(u => ({ uid: u.uid })));
          void trackEvent("fetch", chunk.map(u => u.uid));
          const resultsMap = new Map(res.results.map(r => [r.uid, r.result]));
          const updates = chunk.filter(entry => !res.restrictedUids.has(entry.uid)).map(entry => {
            const fbResult = resultsMap.get(entry.uid);
            if (!fbResult) {
              return { id: entry.id, status: 'error' as const, fetchedAt: new Date().toISOString() };
            }
            const success = fbResult.status === "success" || !!fbResult.name;
            return {
              id: entry.id,
              status: success ? 'success' as const : 'error' as const,
              name: fbResult.name || entry.name,
              username: fbResult.username || entry.username,
              profilePic: fbResult.profile_pic || entry.profilePic,
              followerCount: fbResult.follower_count ?? entry.followerCount,
              hasInstagram: fbResult.has_instagram ?? entry.hasInstagram,
              fetchedAt: new Date().toISOString()
            };
          });
          if (updates.length > 0) updateUIDs(updates);
          if (res.restrictedUids.size > 0) return "restricted" as const;
        } catch (err) {
          console.error("Chunk fetch failed", err);
          updateUIDs(chunk.map(entry => ({
            id: entry.id,
            status: 'error' as const,
            fetchedAt: new Date().toISOString()
          })));
        }
      }
    } finally {
      toFetch.forEach(entry => activeIds.delete(entry.id));
    }
  }, []);

  return {
    uids,
    batchFetch,
    deleteUID,
    appendUIDs,
    toggleSaved,
    clearAllUIDs
  };
}
