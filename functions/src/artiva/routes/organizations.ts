import express from 'express';
import { requireAuth } from '../auth';
import { asyncHandler } from '../errors';
import * as Organizations from '../services/organizations';

/**
 * B2B property-manager accounts (mounted at /api/organizations).
 * - POST   /                                  create organisation (owner)
 * - GET    /mine                              my organisations + roles
 * - GET    /invites/:token                    invite preview (public)
 * - POST   /invites/:token/accept             accept invite (signed in)
 * - GET    /:id                               org detail (members)
 * - PATCH  /:id                               update org (owner/admin)
 * - GET    /:id/team                          members + pending invites
 * - POST   /:id/invites                       invite by email/phone
 * - DELETE /:id/invites/:inviteId             revoke invite
 * - PATCH  /:id/members/:uid                  role + spend limits
 * - DELETE /:id/members/:uid                  remove member / leave
 * - POST   /:id/transfer-ownership            owner only
 * - GET    /:id/audit                         org audit log (owner/admin)
 * - GET|POST /:id/properties                  list / create properties
 * - GET|PATCH|DELETE /:id/properties/:pid     property detail/update/archive
 * - GET    /:id/jobs                          org jobs (members)
 * - GET    /:id/approvals                     approval queue
 * - POST   /:id/approvals/:aid/approve|reject decide (owner/admin, not own)
 * - GET|POST /:id/pool                        preferred artisan pool
 * - DELETE /:id/pool/:artisanId               remove from pool
 * - GET    /:id/statement?month=YYYY-MM       monthly statement summary
 * - GET    /:id/statement.csv?month=          CSV export (not viewer)
 * - GET    /:id/analytics                     spend analytics + KPIs
 * Booking for a property happens through the normal booking endpoints
 * with org_id + property_id in the body (see docs/ORGANIZATIONS.md).
 */

/** Ported from Artiva backend routes/organizations.js (contract preserved). */
const router = express.Router();

router.post('/', requireAuth, asyncHandler(async (req, res) => {
  const organisation = await Organizations.createOrg(req.user.uid, req.body || {});
  return res.status(201).json({ success: true, message: 'Organisation created. You are the owner.', data: { organisation, organization: organisation } });
}));

router.get('/mine', requireAuth, asyncHandler(async (req, res) => {
  const organisations = await Organizations.listMyOrgs(req.user.uid);
  return res.json({ success: true, count: organisations.length, data: { organisations, organizations: organisations } });
}));

router.get('/invites/:token', asyncHandler(async (req, res) => {
  const invite = await Organizations.invitePreview(req.params.token);
  return res.json({ success: true, data: { invite } });
}));

router.post('/invites/:token/accept', requireAuth, asyncHandler(async (req, res) => {
  const result = await Organizations.acceptInvite(req.params.token, req.user);
  return res.json({
    success: true,
    message: result.already_member
      ? 'You are already a member of this organisation.'
      : `Welcome to ${result.organisation.name}.`,
    data: result,
  });
}));

router.get('/:id', requireAuth, asyncHandler(async (req, res) => {
  const organisation = await Organizations.getOrg(req.params.id, req.user.uid);
  return res.json({ success: true, data: { organisation, organization: organisation } });
}));

router.patch('/:id', requireAuth, asyncHandler(async (req, res) => {
  const organisation = await Organizations.updateOrg(req.params.id, req.user.uid, req.body || {});
  return res.json({ success: true, message: 'Organisation updated.', data: { organisation, organization: organisation } });
}));

router.get('/:id/team', requireAuth, asyncHandler(async (req, res) => {
  const team = await Organizations.teamList(req.params.id, req.user.uid);
  return res.json({ success: true, data: team });
}));

router.post('/:id/invites', requireAuth, asyncHandler(async (req, res) => {
  const result = await Organizations.createInvite(req.params.id, req.user.uid, req.body || {});
  return res.status(201).json({
    success: true,
    message: 'Invite created. Share the invite link with your teammate — Artiva has not emailed or texted it.',
    data: result,
  });
}));

router.delete('/:id/invites/:inviteId', requireAuth, asyncHandler(async (req, res) => {
  const invite = await Organizations.revokeInvite(req.params.id, req.user.uid, req.params.inviteId);
  return res.json({ success: true, message: 'Invite revoked.', data: { invite } });
}));

router.patch('/:id/members/:uid', requireAuth, asyncHandler(async (req, res) => {
  const member = await Organizations.updateMember(req.params.id, req.user.uid, req.params.uid, req.body || {});
  return res.json({ success: true, message: 'Team member updated.', data: { member } });
}));

router.delete('/:id/members/:uid', requireAuth, asyncHandler(async (req, res) => {
  const result = await Organizations.removeMember(req.params.id, req.user.uid, req.params.uid);
  return res.json({ success: true, message: 'Team member removed.', data: result });
}));

router.post('/:id/transfer-ownership', requireAuth, asyncHandler(async (req, res) => {
  const organisation = await Organizations.transferOwnership(req.params.id, req.user.uid, req.body || {});
  return res.json({ success: true, message: 'Ownership transferred. You are now an admin.', data: { organisation, organization: organisation } });
}));

router.get('/:id/audit', requireAuth, asyncHandler(async (req, res) => {
  const entries = await Organizations.auditLog(req.params.id, req.user.uid, { limit: req.query.limit });
  return res.json({ success: true, count: entries.length, data: { entries } });
}));

router.get('/:id/properties', requireAuth, asyncHandler(async (req, res) => {
  const properties = await Organizations.listProperties(req.params.id, req.user.uid, {
    includeArchived: req.query.include_archived === 'true',
  });
  return res.json({ success: true, count: properties.length, data: { properties } });
}));

router.post('/:id/properties', requireAuth, asyncHandler(async (req, res) => {
  const property = await Organizations.createProperty(req.params.id, req.user.uid, req.body || {});
  return res.status(201).json({ success: true, message: 'Property added.', data: { property } });
}));

router.get('/:id/properties/:propertyId', requireAuth, asyncHandler(async (req, res) => {
  const property = await Organizations.getProperty(req.params.id, req.user.uid, req.params.propertyId);
  return res.json({ success: true, data: { property } });
}));

router.patch('/:id/properties/:propertyId', requireAuth, asyncHandler(async (req, res) => {
  const property = await Organizations.updateProperty(req.params.id, req.user.uid, req.params.propertyId, req.body || {});
  return res.json({ success: true, message: 'Property updated.', data: { property } });
}));

router.delete('/:id/properties/:propertyId', requireAuth, asyncHandler(async (req, res) => {
  const property = await Organizations.archiveProperty(req.params.id, req.user.uid, req.params.propertyId);
  return res.json({ success: true, message: 'Property archived. Existing jobs and statements keep their history.', data: { property } });
}));

router.get('/:id/jobs', requireAuth, asyncHandler(async (req, res) => {
  const jobs = await Organizations.listOrgJobs(req.params.id, req.user.uid, {
    propertyId: req.query.property_id || null,
    status: req.query.status || null,
  });
  return res.json({ success: true, count: jobs.length, data: { jobs } });
}));

router.get('/:id/approvals', requireAuth, asyncHandler(async (req, res) => {
  const approvals = await Organizations.listApprovals(req.params.id, req.user.uid, {
    status: req.query.status || null,
  });
  return res.json({ success: true, count: approvals.length, data: { approvals } });
}));

router.post('/:id/approvals/:approvalId/approve', requireAuth, asyncHandler(async (req, res) => {
  const approval = await Organizations.decideApproval(req.params.id, req.user.uid, req.params.approvalId, {
    approve: true, reason: req.body?.reason || '',
  });
  return res.json({
    success: true,
    message: 'Approved. The booker can now complete the booking from the organisation dashboard.',
    data: { approval },
  });
}));

router.post('/:id/approvals/:approvalId/reject', requireAuth, asyncHandler(async (req, res) => {
  const approval = await Organizations.decideApproval(req.params.id, req.user.uid, req.params.approvalId, {
    approve: false, reason: req.body?.reason || '',
  });
  return res.json({ success: true, message: 'Rejected. No job was created.', data: { approval } });
}));

router.get('/:id/pool', requireAuth, asyncHandler(async (req, res) => {
  const artisans = await Organizations.listPool(req.params.id, req.user.uid);
  return res.json({ success: true, count: artisans.length, data: { artisans, pool: artisans } });
}));

router.post('/:id/pool', requireAuth, asyncHandler(async (req, res) => {
  const artisanId = req.body?.artisan_id || req.body?.artisanId;
  const result = await Organizations.addToPool(req.params.id, req.user.uid, artisanId);
  return res.status(result.created ? 201 : 200).json({
    success: true,
    message: 'Added to the preferred pool. Pool artisans are invited/ranked first for organisation jobs when eligible.',
    data: result,
  });
}));

router.delete('/:id/pool/:artisanId', requireAuth, asyncHandler(async (req, res) => {
  const result = await Organizations.removeFromPool(req.params.id, req.user.uid, req.params.artisanId);
  return res.json({ success: true, message: 'Removed from the preferred pool.', data: result });
}));

router.get('/:id/statement.csv', requireAuth, asyncHandler(async (req, res) => {
  const { filename, csv } = await Organizations.statementCsv(req.params.id, req.user.uid, {
    month: req.query.month,
  });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(csv);
}));

router.get('/:id/statement', requireAuth, asyncHandler(async (req, res) => {
  const statement = await Organizations.statement(req.params.id, req.user.uid, { month: req.query.month });
  return res.json({ success: true, data: { statement } });
}));

router.get('/:id/analytics', requireAuth, asyncHandler(async (req, res) => {
  const analytics = await Organizations.analytics(req.params.id, req.user.uid);
  return res.json({ success: true, data: { analytics } });
}));

export default router;
