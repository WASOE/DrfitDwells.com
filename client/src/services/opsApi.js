import api from './api';

function authHeaders() {
  const token = localStorage.getItem('adminToken');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function decodeBase64UrlSegment(segment) {
  let base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  return atob(base64);
}

function decodeRoleFromToken() {
  try {
    const token = localStorage.getItem('adminToken');
    if (!token) return null;
    const parts = token.split('.');
    const payloadSegment = parts[0];
    if (!payloadSegment) return null;
    const decoded = JSON.parse(decodeBase64UrlSegment(payloadSegment));
    const role = decoded.role;
    if (role === 'operator' || role === 'cleaner' || role === 'admin') {
      return role;
    }
    return null;
  } catch {
    return null;
  }
}

const opsReadAPI = {
  session: () => api.get('/ops/session', { headers: authHeaders() }),
  dashboard: () => api.get('/ops/dashboard', { headers: authHeaders() }),
  calendar: (params) => api.get('/ops/calendar', { params, headers: authHeaders() }),
  workWindows: (params) => api.get('/ops/work-windows', { params, headers: authHeaders() }),
  reservations: (params) => api.get('/ops/reservations', { params, headers: authHeaders() }),
  reservationsExport: (params) => api.get('/ops/reservations/export', { params, headers: authHeaders() }),
  reservationDetail: (id) => api.get(`/ops/reservations/${id}`, { headers: authHeaders() }),
  reallocateCandidates: (id) =>
    api.get(`/ops/reservations/${id}/reallocate-candidates`, { headers: authHeaders() }),
  rebookCandidates: (id) =>
    api.get(`/ops/reservations/${id}/rebook-candidates`, { headers: authHeaders() }),
  reservationEmailEvents: (id, params) =>
    api.get(`/ops/reservations/${id}/email-events`, { params, headers: authHeaders() }),
  health: () => api.get('/ops/health/readiness', { headers: authHeaders() }),
  cabins: (params) => api.get('/ops/cabins', { params, headers: authHeaders() }),
  cabinDetail: (id) => api.get(`/ops/cabins/${id}`, { headers: authHeaders() }),
  sync: (params) => api.get('/ops/sync', { params, headers: authHeaders() }),
  paymentsSummary: () => api.get('/ops/payments/summary', { headers: authHeaders() }),
  paymentsLedger: (params) => api.get('/ops/payments/ledger', { params, headers: authHeaders() }),
  payoutsList: (params) => api.get('/ops/payments/payouts', { params, headers: authHeaders() }),
  payoutDetail: (id) => api.get(`/ops/payments/payouts/${id}`, { headers: authHeaders() }),
  payoutReconciliationSummary: () => api.get('/ops/payments/payouts/reconciliation-summary', { headers: authHeaders() }),
  promoCodes: () => api.get('/ops/promo-codes', { headers: authHeaders() }),
  creatorPartners: (params) => api.get('/ops/creator-partners', { params, headers: authHeaders() }),
  creatorPartnerStats: () => api.get('/ops/creator-partners/stats', { headers: authHeaders() }),
  creatorPartnerStatsById: (id) => api.get(`/ops/creator-partners/${id}/stats`, { headers: authHeaders() }),
  creatorPartnerBookings: (id, params) =>
    api.get(`/ops/creator-partners/${id}/bookings`, { params, headers: authHeaders() }),
  creatorPartnerCommission: (id, params) =>
    api.get(`/ops/creator-partners/${id}/commission`, { params, headers: authHeaders() }),
  reviews: (params) => api.get('/ops/reviews', { params, headers: authHeaders() }),
  review: (id) => api.get(`/ops/reviews/${id}`, { headers: authHeaders() }),
  communicationsOversight: () => api.get('/ops/communications/oversight', { headers: authHeaders() }),
  manualReview: (params) => api.get('/ops/manual-review', { params, headers: authHeaders() }),
  giftVouchers: (params) => api.get('/ops/gift-vouchers', { params, headers: authHeaders() }),
  giftVoucherDetail: (id) => api.get(`/ops/gift-vouchers/${id}`, { headers: authHeaders() }),
  corporateGiftLeads: (params) => api.get('/ops/corporate-gift-leads', { params, headers: authHeaders() }),
  corporateGiftLead: (id) => api.get(`/ops/corporate-gift-leads/${id}`, { headers: authHeaders() }),
  updateCorporateGiftLead: (id, body) => api.patch(`/ops/corporate-gift-leads/${id}`, body, { headers: authHeaders() }),
  retryCorporateGiftLead: (id, lane) => api.post(`/ops/corporate-gift-leads/${id}/retry/${lane}`, {}, { headers: authHeaders() }),
  insightsSummary: (params) => api.get('/ops/insights/summary', { params, headers: authHeaders() }),
  insightsDataQuality: (params) =>
    api.get('/ops/insights/data-quality', { params, headers: authHeaders() }),
  insightsBookings: (params) => api.get('/ops/insights/bookings', { params, headers: authHeaders() }),
  insightsFilterOptions: (params) =>
    api.get('/ops/insights/filter-options', { params, headers: authHeaders() }),
  insightsReconciliation: (params) =>
    api.get('/ops/insights/reconciliation', { params, headers: authHeaders() }),
  insightsPerformance: (params) =>
    api.get('/ops/insights/performance', { params, headers: authHeaders() }),
  insightsHistoricalDataQuality: (params) =>
    api.get('/ops/insights/historical-data-quality', { params, headers: authHeaders() }),
  conversionSummary: (params) =>
    api.get('/ops/conversion/summary', { params, headers: authHeaders() }),
  conversionRecovery: (params) =>
    api.get('/ops/conversion/recovery', { params, headers: authHeaders() }),
  conversionRecoveryDetail: (id) =>
    api.get(`/ops/conversion/recovery/${id}`, { headers: authHeaders() }),
  conversionRecoveryPreview: (id, body) =>
    api.post(`/ops/conversion/recovery/${id}/preview`, body, { headers: authHeaders() }),
  conversionRecoveryLinks: (id) =>
    api.post(`/ops/conversion/recovery/${id}/links`, {}, { headers: authHeaders() }),
  buildEnquiries: (params) => api.get('/ops/build-enquiries', { params, headers: authHeaders() }),
  buildEnquiryDetail: (id) => api.get(`/ops/build-enquiries/${id}`, { headers: authHeaders() }),
  readinessSummary: () => api.get('/ops/readiness/summary', { headers: authHeaders() }),
  readinessModules: () => api.get('/ops/readiness/modules', { headers: authHeaders() }),
  readinessOverlap: () => api.get('/ops/readiness/overlap', { headers: authHeaders() }),
  readinessParityMismatches: () => api.get('/ops/readiness/parity-mismatches', { headers: authHeaders() }),
  readinessQa: () => api.get('/ops/readiness/qa', { headers: authHeaders() }),
  messagingSystemState: () => api.get('/ops/messaging/system-state', { headers: authHeaders() }),
  messagingRules: () => api.get('/ops/messaging/rules', { headers: authHeaders() }),
  reservationMessagingSummary: (id) => api.get(`/ops/reservations/${id}/messaging/summary`, { headers: authHeaders() }),
  previewGmaMessage: (id, body) =>
    api.post(`/ops/reservations/${id}/messaging/preview`, body, { headers: authHeaders() }),
  messagingDispatchDeliveryEvents: (dispatchId) =>
    api.get(`/ops/messaging/dispatches/${dispatchId}/delivery-events`, { headers: authHeaders() }),
  opsUsers: () => api.get('/ops/users', { headers: authHeaders() })
};

export function getOpsPushConfig() {
  return api.get('/ops/push-config', { headers: authHeaders() });
}

export function getMyOpsPushSubscriptions() {
  return api.get('/ops/push-subscriptions/mine', { headers: authHeaders() });
}

export function registerOpsPushSubscription(payload) {
  return api.post('/ops/push-subscriptions', payload, { headers: authHeaders() });
}

export function deleteOpsPushSubscription(id) {
  return api.delete(`/ops/push-subscriptions/${id}`, { headers: authHeaders() });
}

export function getOpsNotifications({ limit, cursor, unreadOnly } = {}) {
  const params = {};
  if (limit != null) params.limit = limit;
  if (cursor) params.cursor = cursor;
  if (unreadOnly) params.unreadOnly = '1';
  return api.get('/ops/notifications', { params, headers: authHeaders() });
}

export function getOpsNotificationsUnreadCount() {
  return api.get('/ops/notifications/unread-count', { headers: authHeaders() });
}

export function markOpsNotificationRead(id) {
  return api.patch(`/ops/notifications/${id}/read`, {}, { headers: authHeaders() });
}

export function markAllOpsNotificationsRead() {
  return api.post('/ops/notifications/read-all', {}, { headers: authHeaders() });
}

export function sendOpsPushTestNotification() {
  return api.post('/ops/notifications/test', {}, { headers: authHeaders() });
}

export function getOpsPushHealth() {
  return api.get('/ops/push-health', { headers: authHeaders() });
}

const opsWriteAPI = {
  issueManualGiftVoucher: (body) =>
    api.post('/ops/gift-vouchers/actions/issue-manual', body, { headers: authHeaders() }),
  confirmReservation: (id) => api.post(`/ops/reservations/${id}/actions/confirm`, {}, { headers: authHeaders() }),
  checkInReservation: (id) => api.post(`/ops/reservations/${id}/actions/check-in`, {}, { headers: authHeaders() }),
  completeReservation: (id) => api.post(`/ops/reservations/${id}/actions/complete`, {}, { headers: authHeaders() }),
  cancelReservation: (id, reasonOrBody) => {
    const body =
      typeof reasonOrBody === 'string' ? { reason: reasonOrBody } : reasonOrBody || {};
    return api.post(`/ops/reservations/${id}/actions/cancel`, body, { headers: authHeaders() });
  },
  resolveCancellationSettlement: (id, body) =>
    api.post(`/ops/reservations/${id}/actions/resolve-cancellation-settlement`, body, {
      headers: authHeaders()
    }),
  addCancellationReviewNote: (id, body) =>
    api.post(`/ops/reservations/${id}/actions/cancellation-review/note`, body, {
      headers: authHeaders()
    }),
  resolveCancellationReview: (id, body = {}) =>
    api.post(`/ops/reservations/${id}/actions/cancellation-review/resolve`, body, {
      headers: authHeaders()
    }),
  splitDateTransfer: (id, body) =>
    api.post(`/ops/reservations/${id}/actions/split-date-transfer`, body, {
      headers: authHeaders()
    }),
  reassignReservation: (id, payload) => api.post(`/ops/reservations/${id}/actions/reassign`, payload, { headers: authHeaders() }),
  rebookReservation: (id, payload) =>
    api.post(`/ops/reservations/${id}/actions/rebook`, payload, { headers: authHeaders() }),
  markRebookDifferencePaid: (id, payload) =>
    api.post(`/ops/reservations/${id}/actions/rebook-difference-paid`, payload, { headers: authHeaders() }),
  reallocateReservation: (id, payload) => {
    const body = {
      targetUnitId: payload.targetUnitId,
      idempotencyKey: payload.idempotencyKey
    };
    if (payload.reason != null && String(payload.reason).trim() !== '') {
      body.reason = String(payload.reason).trim();
    }
    if (payload.acceptExternalHoldWarnings === true) {
      body.acceptExternalHoldWarnings = true;
    } else if (payload.acceptExternalHoldWarnings === false) {
      body.acceptExternalHoldWarnings = false;
    }
    return api.post(`/ops/reservations/${id}/actions/reallocate`, body, { headers: authHeaders() });
  },
  editReservationDates: (id, payload) => api.post(`/ops/reservations/${id}/actions/edit-dates`, payload, { headers: authHeaders() }),
  editGuestContact: (id, payload) => api.post(`/ops/reservations/${id}/actions/edit-guest-contact`, payload, { headers: authHeaders() }),
  addReservationNote: (id, content) => api.post(`/ops/reservations/${id}/actions/add-note`, { content }, { headers: authHeaders() }),
  previewBookingLifecycleEmail: (id, body) =>
    api.post(`/ops/reservations/${id}/email-actions/preview`, body, { headers: authHeaders() }),
  resendBookingLifecycleEmail: (id, body) =>
    api.post(`/ops/reservations/${id}/email-actions/resend`, body, { headers: authHeaders() }),
  resendGiftVoucher: (id, payload) =>
    api.post(`/ops/gift-vouchers/${id}/actions/resend`, payload, { headers: authHeaders() }),
  voidGiftVoucher: (id, payload) =>
    api.post(`/ops/gift-vouchers/${id}/actions/void`, payload, { headers: authHeaders() }),
  extendGiftVoucherExpiry: (id, payload) =>
    api.post(`/ops/gift-vouchers/${id}/actions/extend-expiry`, payload, { headers: authHeaders() }),
  adjustGiftVoucherBalance: (id, payload) =>
    api.post(`/ops/gift-vouchers/${id}/actions/adjust-balance`, payload, { headers: authHeaders() }),
  updateGiftVoucherRecipientEmail: (id, payload) =>
    api.post(`/ops/gift-vouchers/${id}/actions/update-recipient-email`, payload, { headers: authHeaders() }),
  printGiftVoucherCard: (id) =>
    api.get(`/ops/gift-vouchers/${id}/card/print`, {
      headers: authHeaders(),
      responseType: 'text'
    }),
  sendArrivalInstructions: (id) =>
    api.post(`/ops/communications/reservations/${id}/actions/send-arrival-instructions`, {}, { headers: authHeaders() }),
  /**
   * Resend requires a stable operationId for durable MessageDispatch idempotency.
   * Pass the same resendOperationId on retries of the same click; mint a new one for a new resend.
   */
  resendArrivalInstructions: (id, payload = {}) => {
    const operationId =
      (payload.resendOperationId && String(payload.resendOperationId).trim()) ||
      `ops_arrival_resend_${crypto.randomUUID()}`;
    return api.post(
      `/ops/communications/reservations/${id}/actions/resend-arrival-instructions`,
      { resendOperationId: operationId },
      { headers: { ...authHeaders(), 'x-idempotency-key': operationId } }
    );
  },
  markArrivalCompleted: (id) =>
    api.post(`/ops/communications/reservations/${id}/actions/mark-arrival-completed`, {}, { headers: authHeaders() }),
  cancelMessagingJob: (jobId, body) =>
    api.post(`/ops/messaging/jobs/${jobId}/actions/cancel`, body || {}, { headers: authHeaders() }),
  patchMessagingShadowRuleEnabled: (ruleKey, body) =>
    api.patch(`/ops/messaging/rules/${encodeURIComponent(ruleKey)}/enabled`, body, { headers: authHeaders() }),
  createManualBlock: (payload) => api.post('/ops/availability/manual-blocks', payload, { headers: authHeaders() }),
  convertManualBlockToReservation: (blockId, payload) =>
    api.post(`/ops/availability/manual-blocks/${blockId}/convert`, payload, { headers: authHeaders() }),
  editManualBlock: (blockId, payload) =>
    api.post(`/ops/availability/manual-blocks/${blockId}/edit`, payload, { headers: authHeaders() }),
  removeManualBlock: (blockId, reason) =>
    api.post(`/ops/availability/manual-blocks/${blockId}/remove`, { reason }, { headers: authHeaders() }),
  createMaintenanceBlock: (payload) =>
    api.post('/ops/availability/maintenance-blocks', payload, { headers: authHeaders() }),
  editMaintenanceBlock: (blockId, payload) =>
    api.post(`/ops/availability/maintenance-blocks/${blockId}/edit`, payload, { headers: authHeaders() }),
  removeMaintenanceBlock: (blockId, reason) =>
    api.post(`/ops/availability/maintenance-blocks/${blockId}/remove`, { reason }, { headers: authHeaders() }),
  previewLocationBlock: (payload) =>
    api.post('/ops/availability/location-blocks/preview', payload, { headers: authHeaders() }),
  createLocationBlock: (payload) =>
    api.post('/ops/availability/location-blocks', payload, { headers: authHeaders() }),
  removeLocationBlockGroup: (groupId, reason) =>
    api.post(`/ops/availability/location-blocks/${groupId}/remove`, { reason }, { headers: authHeaders() }),
  createManualReservation: (payload) =>
    api.post('/ops/reservations/manual', payload, { headers: authHeaders() }),
  createCabin: (payload) => api.post('/ops/cabins', payload, { headers: authHeaders() }),
  archiveCabin: (id, payload) =>
    api.post(`/ops/cabins/${id}/archive`, payload, { headers: authHeaders() }),
  uploadCabinImage: (id, file) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post(`/ops/cabins/${id}/images`, fd, {
      headers: { ...authHeaders(), 'Content-Type': 'multipart/form-data' }
    });
  },
  reorderCabinImages: (id, order) =>
    api.patch(`/ops/cabins/${id}/images/reorder`, { order }, { headers: authHeaders() }),
  updateCabinImage: (id, imageId, payload) =>
    api.patch(`/ops/cabins/${id}/images/${imageId}`, payload, { headers: authHeaders() }),
  updateCabinContent: (id, payload) =>
    api.patch(`/ops/cabins/${id}/content`, payload, { headers: authHeaders() }),
  updateCabinArrival: (id, payload) =>
    api.patch(`/ops/cabins/${id}/arrival`, payload, { headers: authHeaders() }),
  updateCabinTransportCutoffs: (id, payload) =>
    api.patch(`/ops/cabins/${id}/transport-cutoffs`, payload, { headers: authHeaders() }),
  updateCabinTransportOptions: (id, payload) =>
    api.patch(`/ops/cabins/${id}/transport-options`, payload, { headers: authHeaders() }),
  updateCabinOccupancy: (id, payload) =>
    api.patch(`/ops/cabins/${id}/occupancy`, payload, { headers: authHeaders() }),
  updateCabinPricing: (id, payload) =>
    api.patch(`/ops/cabins/${id}/pricing`, payload, { headers: authHeaders() }),
  updateCabinExperiences: (id, payload) =>
    api.patch(`/ops/cabins/${id}/experiences`, payload, { headers: authHeaders() }),
  deleteCabinImage: (id, imageId) =>
    api.delete(`/ops/cabins/${id}/images/${imageId}`, { headers: authHeaders() }),
  createPromoCode: (payload) =>
    api.post('/ops/promo-codes', payload, { headers: authHeaders() }),
  updatePromoCode: (promoCodeId, payload) =>
    api.patch(`/ops/promo-codes/${promoCodeId}`, payload, { headers: authHeaders() }),
  createCreatorPartner: (payload) =>
    api.post('/ops/creator-partners', payload, { headers: authHeaders() }),
  updateCreatorPartner: (id, payload) =>
    api.patch(`/ops/creator-partners/${id}`, payload, { headers: authHeaders() }),
  recalculateCreatorPartnerCommission: (id) =>
    api.post(`/ops/creator-partners/${id}/recalculate`, {}, { headers: authHeaders() }),
  /** Batch 11B: single-use magic verify URL (OPS-only). Body optional: { sentToEmail }. */
  createCreatorPartnerPortalLink: (id, body = {}) =>
    api.post(`/ops/creator-partners/${id}/portal-link`, body, { headers: authHeaders() }),
  approveCreatorCommission: (id, payload = {}) =>
    api.post(`/ops/creator-commissions/${id}/approve`, payload, { headers: authHeaders() }),
  markCreatorCommissionPaid: (id, payload = {}) =>
    api.post(`/ops/creator-commissions/${id}/mark-paid`, payload, { headers: authHeaders() }),
  voidCreatorCommission: (id, payload) =>
    api.post(`/ops/creator-commissions/${id}/void`, payload, { headers: authHeaders() }),
  createReview: (payload) =>
    api.post('/ops/reviews', payload, { headers: authHeaders() }),
  deleteReview: (reviewId) =>
    api.delete(`/ops/reviews/${reviewId}`, { headers: authHeaders() }),
  updateReviewStatus: (reviewId, status) =>
    api.patch(`/ops/reviews/${reviewId}/status`, { status }, { headers: authHeaders() }),
  updateReview: (reviewId, payload) =>
    api.patch(`/ops/reviews/${reviewId}`, payload, { headers: authHeaders() }),
  patchUnitChannelLabel: (unitId, payloadOrLabel) => {
    const payload =
      typeof payloadOrLabel === 'object' && payloadOrLabel !== null
        ? payloadOrLabel
        : { airbnbListingLabel: payloadOrLabel };
    return api.patch(`/ops/cabins/units/${unitId}`, payload, { headers: authHeaders() });
  },
  createOpsUser: (payload) => api.post('/ops/users', payload, { headers: authHeaders() }),
  updateOpsUser: (id, payload) => api.patch(`/ops/users/${id}`, payload, { headers: authHeaders() }),
  setOpsUserPassword: (id, password) =>
    api.post(`/ops/users/${id}/password`, { password }, { headers: authHeaders() }),
  resolveManualReviewItem: (id, body) =>
    api.post(`/ops/manual-review/${id}/resolve`, body, { headers: authHeaders() }),
  patchBuildEnquiryStatus: (id, status) =>
    api.patch(`/ops/build-enquiries/${id}`, { status }, { headers: authHeaders() })
};

export { opsReadAPI, opsWriteAPI, decodeRoleFromToken };
