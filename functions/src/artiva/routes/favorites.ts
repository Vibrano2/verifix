/** Ported from Artiva backend routes/favorites.js (contract preserved). */
import express from 'express';
const router = express.Router();
import { requireAuth } from '../auth';
import * as FavoritesService from '../services/favorites';
import { asyncHandler } from '../errors';

/** Own favorites with public artisan card data, newest first. */
router.get('/', requireAuth, asyncHandler(async (req, res) => {
  const favorites = await FavoritesService.listFavorites(req.user.uid);
  return res.json({ success: true, count: favorites.length, data: { favorites, artisans: favorites } });
}));

/** Favorite artisan ids for frontend heart-state hydration. */
router.get('/ids', requireAuth, asyncHandler(async (req, res) => {
  const ids = await FavoritesService.favoriteIds(req.user.uid);
  return res.json({ success: true, count: ids.length, data: { artisan_ids: ids } });
}));

/** Idempotent add. */
router.post('/:artisanId', requireAuth, asyncHandler(async (req, res) => {
  const result = await FavoritesService.addFavorite(req.user.uid, req.params.artisanId);
  return res.status(result.created ? 201 : 200).json({ success: true, data: result });
}));

/** Idempotent remove. */
router.delete('/:artisanId', requireAuth, asyncHandler(async (req, res) => {
  const result = await FavoritesService.removeFavorite(req.user.uid, req.params.artisanId);
  return res.json({ success: true, data: result });
}));

export default router;
