'use strict';

/*
 * Admin email actions, called from api/welcome-email.js after its admin check.
 * Each module exports ACTIONS: { name: async (body, auth, ctx) => result }.
 * New actions go in a module here; no new function files (the API is at Vercel's 12-function limit).
 */

const contacts = require('./_email-contacts.js');
const spamCheck = require('./_email-spam-check.js');
const templateStore = require('./_email-template-store.js');
const campaigns = require('./_email-campaigns.js');
const campaignStats = require('./_email-campaign-stats.js');

const ACTIONS = {
  ...contacts.ACTIONS,
  ...spamCheck.ACTIONS,
  ...templateStore.ACTIONS,
  ...campaigns.ACTIONS,
  ...campaignStats.ACTIONS,
};

const EMAIL_ADMIN_ACTIONS = new Set(Object.keys(ACTIONS));

async function handleEmailAdminAction(action, body, res, auth, ctx = {}) {
  try {
    const result = await ACTIONS[action](body || {}, auth, ctx);
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    const status = Number(err?.status) >= 400 && Number(err?.status) < 600 ? Number(err.status) : 500;
    return res.status(status).json({ error: err?.message || 'Email action failed' });
  }
}

module.exports = { EMAIL_ADMIN_ACTIONS, handleEmailAdminAction, handleQueueRequest: campaigns.handleQueueRequest, ACTIONS };
