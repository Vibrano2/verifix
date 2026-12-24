import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { publicArtisan, toIso } from '../helpers';

/**
 * Client favorites: one doc per (client, artisan) at
 * favorites/{clientUid}_{artisanId}. Add/remove are idempotent. Lists return
 * public artisan card data only — never phone/bank/private fields.
 */

const now = (): any => fb.FieldValue.serverTimestamp();
export const favoriteId = (clientUid: string, artisanId: string): string => `${clientUid}_${artisanId}`;

/** Favorites are a client feature; artisans/admins don't favorite artisans. */
async function assertClient(uid: string): Promise<void> {
  const [userSnap, profileSnap] = await Promise.all([
    fb.db.collection('users').doc(uid).get(),
    fb.db.collection('artisanProfiles').doc(uid).get(),
  ]);
  const role = userSnap.exists ? userSnap.data().role : null;
  if (role === 'artisan' || role === 'admin' || (role !== 'client' && profileSnap.exists)) {
    throw new ApiError(403, 'Only clients can save favorite artisans.', 'CLIENT_ONLY');
  }
}

export async function addFavorite(clientUid: string, artisanId: any): Promise<DocData> {
  if (!artisanId) throw new ApiError(400, 'artisanId is required');
  if (artisanId === clientUid) {
    throw new ApiError(400, 'You cannot favorite yourself.', 'SELF_FAVORITE');
  }
  await assertClient(clientUid);
  const profileSnap = await fb.db.collection('artisanProfiles').doc(artisanId).get();
  if (!profileSnap.exists) throw new ApiError(404, 'Artisan not found', 'ARTISAN_NOT_FOUND');
  const ref = fb.db.collection('favorites').doc(favoriteId(clientUid, artisanId));
  const existing = await ref.get();
  if (!existing.exists) {
    await ref.set({ clientId: clientUid, artisanId, createdAt: now(), updatedAt: now() });
    // Favorite count feeds the Client Favourite badge.
    await require('./trust').recomputeQuietly(artisanId, 'favorite_added');
  }
  return { artisan_id: artisanId, is_favorite: true, created: !existing.exists };
}

export async function removeFavorite(clientUid: string, artisanId: any): Promise<DocData> {
  if (!artisanId) throw new ApiError(400, 'artisanId is required');
  await assertClient(clientUid);
  const ref = fb.db.collection('favorites').doc(favoriteId(clientUid, artisanId));
  const existing = await ref.get();
  if (existing.exists) {
    await ref.delete();
    await require('./trust').recomputeQuietly(artisanId, 'favorite_removed');
  }
  return { artisan_id: artisanId, is_favorite: false, removed: existing.exists };
}

export async function favoriteIds(clientUid: string): Promise<any[]> {
  const snap = await fb.db.collection('favorites').where('clientId', '==', clientUid).limit(500).get();
  return snap.docs.map((d: any) => d.data().artisanId).filter(Boolean);
}

export async function listFavorites(clientUid: string): Promise<DocData[]> {
  await assertClient(clientUid);
  const snap = await fb.db.collection('favorites').where('clientId', '==', clientUid).limit(500).get();
  const favorites = snap.docs.map((d: any) => d.data());
  const rows = await Promise.all(favorites.map(async (fav: DocData) => {
    const profileSnap = await fb.db.collection('artisanProfiles').doc(fav.artisanId).get();
    if (!profileSnap.exists) return null; // artisan profile deleted; skip honestly
    return {
      ...publicArtisan(fav.artisanId, profileSnap.data()),
      is_favorite: true,
      favorited_at: toIso(fav.createdAt),
    };
  }));
  return rows
    .filter(Boolean)
    .sort((a: any, b: any) => String(b.favorited_at || '').localeCompare(String(a.favorited_at || '')));
}
