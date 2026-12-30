const express = require('express');
const { body, validationResult } = require('express-validator');
const { validateId } = require('../../../middleware/validateId');
const Booking = require('../../../models/Booking');
const ReservationCreditRequest = require('../../../models/ReservationCreditRequest');
const featureFlags = require('../../../utils/featureFlags');
const { canUseMongoTransactions } = require('../../../utils/mongoTransactions');
const {
  approveReservationCreditRequest,
  denyReservationCreditRequest,
  ReservationCreditApprovalError
} = require('../../../services/creditRequests/reservationCreditApprovalService');
const { revalidateForApproval } = require('../../../services/creditRequests/reservationCreditRequestService');
const winterChoices = require('../../../services/winterChoices/winterChoiceService');
const { formatSofiaDateOnly } = require('../../../utils/dateTime');
const {
  getReservationsWorkspaceReadModel,
  getReservationsExportRows,
  validateStayScope,
  validateOpsBucket
} = require('../../../services/ops/readModels/reservationsReadModel');
const { getReservationDetailReadModel } = require('../../../services/ops/readModels/reservationDetailReadModel');
const {
  getReallocateCandidatesReadModel
} = require('../../../services/ops/readModels/reallocateCandidatesReadModel');
const {
  transitionReservation,
  resolveCancellationSettlement,
  reassignReservation,
  editReservationDates,
  addReservationNote,
  createManualReservation
} = require('../../../services/ops/domain/reservationWriteService');
const { reallocateReservation } = require('../../../services/stayChange/reallocateStayChangeService');
const { rebookReservation } = require('../../../services/stayChange/rebookStayChangeService');
const { assertRebookEnabled } = require('../../../services/stayChange/rebookWriteGate');
const { recordRebookDifferencePayment } = require('../../../services/stayChange/rebookDifferencePaymentService');
const { getRebookCandidatesReadModel } = require('../../../services/ops/readModels/rebookCandidatesReadModel');
const { editGuestContact } = require('../../../services/ops/domain/guestWriteService');
const {
  previewBookingLifecycleEmail,
  resendBookingLifecycleEmail,
  listBookingEmailEvents
} = require('../../../controllers/shared/bookingLifecycleEmailController');
const { requirePermission, ACTIONS } = require('../../../services/permissionService');
const { getReservationMessagingSummary } = require('../../../services/ops/readModels/guestMessageAutomationOpsReadModel');
const {
  previewGmaMessageForReservation,
  MessageTemplatePreviewError
} = require('../../../services/messaging/messageTemplatePreviewService');

const router = express.Router();

function validateLifecycleEmailBody(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      success: false,
      message: 'Validation failed',
      errors: errors.array()
    });
  }
  next();
}

function handleDomainError(res, error) {
  if (error.code === 'PERMISSION_DENIED') {
    return res.status(error.status || 403).json({ success: false, errorType: 'permission', message: error.message, details: error.permission || null });
  }
  if (error.code === 'AUDIT_WRITE_FAILED') {
    return res.status(500).json({ success: false, errorType: 'audit_failure', message: 'Action blocked because audit write failed' });
  }
  const map = {
    invalid_transition: 409,
    validation: 400,
    conflict: 409,
    dependency_failure: 502
  };
  if (error.type && map[error.type]) {
    return res.status(error.status || map[error.type]).json({
      success: false,
      errorType: error.type,
      message: error.message,
      details: error.details || null
    });
  }
  return res.status(500).json({ success: false, errorType: 'dependency_failure', message: error.message });
}

router.get('/', async (req, res) => {
  try {
    const stayScopeError = validateStayScope(req.query.stayScope);
    if (stayScopeError) {
      return res.status(400).json({ success: false, errorType: 'validation', message: stayScopeError });
    }
    const opsBucketError = validateOpsBucket(req.query.opsBucket);
    if (opsBucketError) {
      return res.status(400).json({ success: false, errorType: 'validation', message: opsBucketError });
    }
    const data = await getReservationsWorkspaceReadModel(req.query);
    return res.json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/export', async (req, res) => {
  try {
    const stayScopeError = validateStayScope(req.query.stayScope);
    if (stayScopeError) {
      return res.status(400).json({ success: false, errorType: 'validation', message: stayScopeError });
    }
    const opsBucketError = validateOpsBucket(req.query.opsBucket);
    if (opsBucketError) {
      return res.status(400).json({ success: false, errorType: 'validation', message: opsBucketError });
    }
    const { page, limit, ...exportQuery } = req.query;
    const rows = await getReservationsExportRows(exportQuery);
    return res.json({ success: true, data: { rows, total: rows.length } });
  } catch (error) {
    if (error.type === 'export_too_large') {
      return res.status(error.status || 413).json({
        success: false,
        errorType: 'export_too_large',
        message: error.message,
        details: error.details || null
      });
    }
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/manual', async (req, res) => {
  try {
    const data = await createManualReservation({
      cabinId: req.body?.cabinId,
      unitId: req.body?.unitId || null,
      cabinTypeId: req.body?.cabinTypeId || null,
      checkInDate: req.body?.checkIn ?? req.body?.checkInDate,
      checkOutDate: req.body?.checkOut ?? req.body?.checkOutDate,
      adults: req.body?.adults,
      children: req.body?.children,
      guestInfo: req.body?.guestInfo,
      initialStatus: req.body?.initialStatus ?? 'pending',
      note: req.body?.note,
      acceptExternalHoldWarnings: Boolean(req.body?.acceptExternalHoldWarnings),
      paymentPlaceholderNote: req.body?.paymentPlaceholderNote,
      manualReservationPurpose: req.body?.manualReservationPurpose,
      sendGuestConfirmationEmail: req.body?.sendGuestConfirmationEmail,
      reason: req.body?.reason || null,
      ctx: { req, user: req.user, route: 'POST /api/ops/reservations/manual' }
    });
    return res.status(201).json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post(
  '/:id/email-actions/preview',
  validateId('id'),
  [
    body('templateKey')
      .isIn(['booking_received', 'booking_confirmed', 'booking_cancelled'])
      .withMessage('templateKey must be booking_received, booking_confirmed, or booking_cancelled')
  ],
  validateLifecycleEmailBody,
  previewBookingLifecycleEmail
);

router.post(
  '/:id/email-actions/resend',
  validateId('id'),
  [
    body('templateKey')
      .isIn(['booking_received', 'booking_confirmed', 'booking_cancelled'])
      .withMessage('templateKey must be booking_received, booking_confirmed, or booking_cancelled'),
    body('overrideRecipient').optional({ checkFalsy: true }).isEmail().withMessage('overrideRecipient must be a valid email')
  ],
  validateLifecycleEmailBody,
  resendBookingLifecycleEmail
);

router.get('/:id/email-events', validateId('id'), listBookingEmailEvents);

router.get('/:id/messaging/summary', validateId('id'), async (req, res) => {
  try {
    requirePermission({ role: req.user?.role, action: ACTIONS.OPS_MESSAGING_READ });
    const data = await getReservationMessagingSummary(req.params.id);
    if (!data) {
      return res.status(404).json({ success: false, message: 'Reservation not found' });
    }
    return res.json({ success: true, data });
  } catch (err) {
    if (err?.code === 'PERMISSION_DENIED') {
      return res.status(err.status || 403).json({ success: false, errorType: 'permission', message: err.message });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.post(
  '/:id/messaging/preview',
  validateId('id'),
  [
    body('ruleKey')
      .isString()
      .trim()
      .notEmpty()
      .withMessage('ruleKey is required'),
    body('channel')
      .isIn(['email', 'whatsapp'])
      .withMessage('channel must be email or whatsapp')
  ],
  validateLifecycleEmailBody,
  async (req, res) => {
    try {
      requirePermission({ role: req.user?.role, action: ACTIONS.OPS_MESSAGING_READ });
      const data = await previewGmaMessageForReservation({
        reservationId: req.params.id,
        ruleKey: req.body.ruleKey,
        channel: req.body.channel
      });
      res.set('Cache-Control', 'no-store');
      return res.json({ success: true, data });
    } catch (err) {
      if (err?.code === 'PERMISSION_DENIED') {
        return res.status(err.status || 403).json({ success: false, errorType: 'permission', message: err.message });
      }
      if (err instanceof MessageTemplatePreviewError) {
        return res.status(err.status || 400).json({
          success: false,
          errorType: err.errorType || 'validation',
          message: err.message,
          details: err.details || null
        });
      }
      return res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.get('/credit-requests', async (req, res) => {
  try {
    requirePermission({ role: req.user?.role, action: ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_READ });
    // One list for credit and date-change requests. Credit requests need the
    // credit approval activation; date changes need only the winter choices flag.
    const creditActive = featureFlags.isReservationCreditApprovalEnabled() && (await canUseMongoTransactions());
    const winterActive = featureFlags.isValleyWinterChoicesEnabled();
    if (!creditActive && !winterActive) {
      if (!(await requireCreditApprovalActivation(res))) return;
    }
    const status = typeof req.query.status === 'string' ? req.query.status : 'actionable';
    const statusFilter =
      status === 'all'
        ? {}
        : status === 'actionable'
          ? { status: { $in: ['pending', 'processing', 'needs_review'] } }
          : { status };
    const types = [...(creditActive ? ['credit', null] : []), ...(winterActive ? ['date_change'] : [])];
    const typeFilter = { requestType: { $in: types } };
    const filter = { ...statusFilter, ...typeFilter };
    const [items, pendingCount, processingCount, needsReviewCount] = await Promise.all([
      ReservationCreditRequest.find(filter).sort({ requestedAt: -1 }).limit(200).lean(),
      ReservationCreditRequest.countDocuments({ ...typeFilter, status: 'pending' }),
      ReservationCreditRequest.countDocuments({ ...typeFilter, status: 'processing' }),
      ReservationCreditRequest.countDocuments({ ...typeFilter, status: 'needs_review' })
    ]);
    const bookings = await Booking.find({ _id: { $in: items.map((r) => r.bookingId) } }).lean();
    const byId = new Map(bookings.map((b) => [String(b._id), b]));
    const { computeConvertibleValueBreakdown } = require('../../../services/creditRequests/convertibleValueService');
    const mapped = await Promise.all(items.map(async (r) => {
      const booking = byId.get(String(r.bookingId)) || null;
      const item = mapCreditRequestListItem(r, booking);
      const stay = await winterChoices.describeStayForOps(booking);
      item.guestFirstName = booking?.guestInfo?.firstName || null;
      item.propertyName = stay.propertyName;
      item.nights = stay.nights;
      if (item.requestType === 'credit') {
        // Amount the guest would receive: the persisted decision, else today's breakdown.
        if (item.approvedAmounts) item.creditCents = item.approvedAmounts.totalRecoverableCents;
        else if (booking) {
          const b = await computeConvertibleValueBreakdown({ booking }).catch(() => null);
          item.creditCents = b?.ok ? b.totalRecoverableCents : null;
        } else item.creditCents = null;
      }
      return item;
    }));
    return res.json({
      success: true,
      data: {
        pendingCount,
        processingCount,
        needsReviewCount,
        items: mapped
      }
    });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

/** Valley winter choice: guests who confirmed they keep their booking. */
router.get('/winter-acknowledgements', async (req, res) => {
  try {
    requirePermission({ role: req.user?.role, action: ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_READ });
    if (!featureFlags.isValleyWinterChoicesEnabled()) {
      return res.status(404).json({ success: false, message: 'Not found' });
    }
    return res.json({ success: true, data: { items: await winterChoices.listWinterAcknowledgements() } });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.get('/:id', async (req, res) => {
  try {
    const data = await getReservationDetailReadModel(req.params.id);
    if (!data) {
      return res.status(404).json({ success: false, message: 'Reservation not found' });
    }
    return res.json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/:id/rebook-candidates', validateId('id'), async (req, res) => {
  try {
    const data = await getRebookCandidatesReadModel(req.params.id, { user: req.user });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.get('/:id/reallocate-candidates', validateId('id'), async (req, res) => {
  try {
    const data = await getReallocateCandidatesReadModel(req.params.id, {
      user: req.user
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

// PATCH /api/ops/reservations/:id/cleaning-notes  body: { cleaningNotes: string|null }
router.patch('/:id/cleaning-notes', validateId('id'), async (req, res) => {
  try {
    requirePermission({
      role: req.user?.role,
      modules: req.user?.modules,
      action: ACTIONS.OPS_RESERVATIONS_CLEANING_NOTES_WRITE
    });
    let cleaningNotes = req.body?.cleaningNotes;
    if (cleaningNotes === undefined) cleaningNotes = null;
    if (cleaningNotes !== null) {
      if (typeof cleaningNotes !== 'string') {
        return res.status(400).json({ success: false, message: 'cleaningNotes must be a string or null.' });
      }
      cleaningNotes = cleaningNotes.trim();
      if (cleaningNotes.length > 1000) {
        return res.status(400).json({ success: false, message: 'cleaningNotes cannot exceed 1000 characters.' });
      }
      if (cleaningNotes === '') cleaningNotes = null;
    }
    const booking = await Booking.findByIdAndUpdate(
      req.params.id,
      { $set: { cleaningNotes } },
      { new: true, runValidators: true }
    ).select('_id cleaningNotes');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Reservation not found.' });
    }
    return res.json({
      success: true,
      data: { bookingId: String(booking._id), cleaningNotes: booking.cleaningNotes || null }
    });
  } catch (error) {
    if (error?.code === 'PERMISSION_DENIED') {
      return res.status(error.status || 403).json({ success: false, errorType: 'permission', message: error.message });
    }
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/:id/actions/confirm', async (req, res) => {
  try {
    const data = await transitionReservation({
      bookingId: req.params.id,
      kind: 'confirm',
      ctx: { req, user: req.user, route: 'POST /api/ops/reservations/:id/actions/confirm' }
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post('/:id/actions/check-in', async (req, res) => {
  try {
    const data = await transitionReservation({
      bookingId: req.params.id,
      kind: 'checkIn',
      ctx: { req, user: req.user, route: 'POST /api/ops/reservations/:id/actions/check-in' }
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post('/:id/actions/complete', async (req, res) => {
  try {
    const data = await transitionReservation({
      bookingId: req.params.id,
      kind: 'complete',
      ctx: { req, user: req.user, route: 'POST /api/ops/reservations/:id/actions/complete' }
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post('/:id/actions/cancel', async (req, res) => {
  try {
    const data = await transitionReservation({
      bookingId: req.params.id,
      kind: 'cancel',
      reason: req.body?.reason || null,
      settlement: req.body?.settlement || null,
      ctx: { req, user: req.user, route: 'POST /api/ops/reservations/:id/actions/cancel' }
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post('/:id/actions/cancellation-review/note', validateId('id'), async (req, res) => {
  try {
    const {
      addCancellationReviewNote
    } = require('../../../services/splitCancellationReviewService');
    const review = await addCancellationReviewNote({
      bookingId: req.params.id,
      text: req.body?.text || req.body?.note || null,
      actorId: req.user?.id || req.user?.email || 'ops'
    });
    return res.json({ success: true, data: { cancellationReview: review } });
  } catch (error) {
    const status = error.code === 'NOTE_REQUIRED' || error.code === 'REVIEW_NOT_OPEN' ? 400 : 500;
    return res.status(status).json({
      success: false,
      error: { code: error.code || 'INTERNAL', message: error.message }
    });
  }
});

router.post('/:id/actions/cancellation-review/resolve', validateId('id'), async (req, res) => {
  try {
    const {
      resolveCancellationReview
    } = require('../../../services/splitCancellationReviewService');
    const data = await resolveCancellationReview({
      bookingId: req.params.id,
      note: req.body?.note || null,
      actorId: req.user?.id || req.user?.email || 'ops'
    });
    // Explicit: does not cancel booking or release inventory.
    return res.json({
      success: true,
      data: {
        cancellationReview: data.cancellationReview,
        bookingStatus: data.bookingStatus,
        cancelled: false
      }
    });
  } catch (error) {
    const status = error.code === 'REVIEW_MISSING' ? 404 : 400;
    return res.status(status).json({
      success: false,
      error: { code: error.code || 'INTERNAL', message: error.message }
    });
  }
});

router.post('/:id/actions/split-date-transfer', validateId('id'), async (req, res) => {
  try {
    const { transferSplitBookingDates } = require('../../../services/splitDateTransferService');
    const data = await transferSplitBookingDates({
      bookingId: req.params.id,
      newCheckIn: req.body?.newCheckIn || req.body?.checkIn,
      newCheckOut: req.body?.newCheckOut || req.body?.checkOut,
      actorId: req.user?.id || req.user?.email || 'ops',
      idempotencyKey: req.body?.idempotencyKey || req.headers['x-idempotency-key'] || null,
      // Availability must be confirmed by caller-provided authoritative check in service tests;
      // production ops path requires skipAvailabilityCheck !== true.
      skipAvailabilityCheck: false,
      availabilityCheckFn: async () => Boolean(req.body?.availabilityConfirmed === true)
    });
    return res.json({ success: true, data });
  } catch (error) {
    const status = error.code === 'BOOKING_NOT_FOUND' ? 404 : 409;
    return res.status(status).json({
      success: false,
      error: { code: error.code || 'INTERNAL', message: error.message, details: error.details || null }
    });
  }
});

router.post('/:id/actions/resolve-cancellation-settlement', validateId('id'), async (req, res) => {
  try {
    const data = await resolveCancellationSettlement({
      bookingId: req.params.id,
      reason: req.body?.reason || null,
      settlement: req.body?.settlement || null,
      ctx: {
        req,
        user: req.user,
        route: 'POST /api/ops/reservations/:id/actions/resolve-cancellation-settlement'
      }
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post('/:id/actions/reassign', async (req, res) => {
  try {
    const data = await reassignReservation({
      bookingId: req.params.id,
      toCabinId: req.body?.toCabinId,
      acceptExternalHoldWarnings: Boolean(req.body?.acceptExternalHoldWarnings),
      reason: req.body?.reason || null,
      ctx: { req, user: req.user, route: 'POST /api/ops/reservations/:id/actions/reassign' }
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post(
  '/:id/actions/reallocate',
  validateId('id'),
  [
    body('targetUnitId').isMongoId().withMessage('targetUnitId is required'),
    body('idempotencyKey')
      .isString()
      .trim()
      .isLength({ min: 8, max: 128 })
      .withMessage('idempotencyKey is required (8–128 characters)'),
    body('reason').optional({ nullable: true }).isString().isLength({ max: 500 }),
    body('acceptExternalHoldWarnings').optional().isBoolean()
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errorType: 'validation',
        message: 'Validation failed',
        errors: errors.array()
      });
    }

    const allowed = new Set([
      'targetUnitId',
      'idempotencyKey',
      'reason',
      'acceptExternalHoldWarnings'
    ]);
    const unknown = Object.keys(req.body || {}).filter((k) => !allowed.has(k));
    if (unknown.length > 0) {
      return res.status(400).json({
        success: false,
        errorType: 'validation',
        message: 'Unknown or disallowed REALLOCATE fields',
        details: { unknown }
      });
    }

    try {
      const data = await reallocateReservation({
        bookingId: req.params.id,
        targetUnitId: req.body.targetUnitId,
        idempotencyKey: req.body.idempotencyKey,
        reason: req.body.reason || null,
        acceptExternalHoldWarnings: Boolean(req.body.acceptExternalHoldWarnings),
        ctx: {
          req,
          user: req.user,
          route: 'POST /api/ops/reservations/:id/actions/reallocate',
          idempotencyKey: req.body.idempotencyKey
        }
      });
      return res.json({ success: true, data });
    } catch (error) {
      return handleDomainError(res, error);
    }
  }
);

router.post(
  '/:id/actions/rebook',
  validateId('id'),
  [
    body('idempotencyKey')
      .isString()
      .trim()
      .isLength({ min: 8, max: 128 })
      .withMessage('idempotencyKey is required (8–128 characters)'),
    body('targetCabinId').optional({ nullable: true }).isMongoId(),
    body('targetCabinTypeId').optional({ nullable: true }).isMongoId(),
    body('targetUnitId').optional({ nullable: true }).isMongoId(),
    body('reason').optional({ nullable: true }).isString().isLength({ max: 500 }),
    body('acceptExternalHoldWarnings').optional().isBoolean(),
    body('waiveUpgradeCents').optional({ nullable: true }).isInt({ min: 0 }),
    body('upgradeSettlement').optional({ nullable: true }).isIn(['complimentary', 'bank_transfer', 'revolut']),
    body('additionalChargeCents').optional({ nullable: true }).isInt({ min: 0 }),
    body('downgradeDifferenceCents').optional({ nullable: true }).isInt({ min: 0 })
  ],
  async (req, res) => {
    try {
      assertRebookEnabled();
    } catch (error) {
      return handleDomainError(res, error);
    }
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errorType: 'validation',
        message: 'Validation failed',
        errors: errors.array()
      });
    }

    const allowed = new Set([
      'idempotencyKey',
      'targetCabinId',
      'targetCabinTypeId',
      'targetUnitId',
      'reason',
      'acceptExternalHoldWarnings',
      'waiveUpgradeCents',
      'upgradeSettlement',
      'additionalChargeCents',
      'downgradeDifferenceCents'
    ]);
    const unknown = Object.keys(req.body || {}).filter((k) => !allowed.has(k));
    if (unknown.length > 0) {
      return res.status(400).json({
        success: false,
        errorType: 'validation',
        message: 'Unknown or disallowed REBOOK fields',
        details: { unknown }
      });
    }

    const hasCabin = Boolean(req.body?.targetCabinId);
    const hasMulti = Boolean(req.body?.targetCabinTypeId || req.body?.targetUnitId);
    if (hasCabin === hasMulti) {
      return res.status(400).json({
        success: false,
        errorType: 'validation',
        message: 'Provide exactly one of targetCabinId or (targetCabinTypeId + targetUnitId)',
        details: { code: 'INVALID_TARGET' }
      });
    }
    if (!hasCabin && !(req.body?.targetCabinTypeId && req.body?.targetUnitId)) {
      return res.status(400).json({
        success: false,
        errorType: 'validation',
        message: 'Multi target requires both targetCabinTypeId and targetUnitId',
        details: { code: 'INVALID_TARGET' }
      });
    }

    try {
      const data = await rebookReservation({
        bookingId: req.params.id,
        targetCabinId: req.body.targetCabinId || null,
        targetCabinTypeId: req.body.targetCabinTypeId || null,
        targetUnitId: req.body.targetUnitId || null,
        idempotencyKey: req.body.idempotencyKey,
        reason: req.body.reason || null,
        acceptExternalHoldWarnings: Boolean(req.body.acceptExternalHoldWarnings),
        waiveUpgradeCents: req.body.waiveUpgradeCents == null ? 0 : Number(req.body.waiveUpgradeCents),
        upgradeSettlement: req.body.upgradeSettlement || null,
        additionalChargeCents: req.body.additionalChargeCents == null ? 0 : Number(req.body.additionalChargeCents),
        downgradeDifferenceCents:
          req.body.downgradeDifferenceCents == null ? 0 : Number(req.body.downgradeDifferenceCents),
        ctx: {
          req,
          user: req.user,
          route: 'POST /api/ops/reservations/:id/actions/rebook',
          idempotencyKey: req.body.idempotencyKey
        }
      });
      return res.json({ success: true, data });
    } catch (error) {
      return handleDomainError(res, error);
    }
  }
);

router.post(
  '/:id/actions/rebook-difference-paid',
  validateId('id'),
  [
    body('method').isIn(['bank_transfer', 'revolut']).withMessage('method must be bank_transfer or revolut'),
    body('reference').optional({ nullable: true }).isString().isLength({ max: 200 })
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errorType: 'validation',
        message: 'Validation failed',
        errors: errors.array()
      });
    }
    try {
      const data = await recordRebookDifferencePayment({
        bookingId: req.params.id,
        method: req.body.method,
        reference: req.body.reference || null,
        ctx: {
          req,
          user: req.user,
          route: 'POST /api/ops/reservations/:id/actions/rebook-difference-paid'
        }
      });
      return res.json({ success: true, data });
    } catch (error) {
      return handleDomainError(res, error);
    }
  }
);

router.post('/:id/actions/edit-dates', async (req, res) => {
  try {
    const data = await editReservationDates({
      bookingId: req.params.id,
      checkInDate: req.body?.checkInDate,
      checkOutDate: req.body?.checkOutDate,
      reason: req.body?.reason || null,
      ctx: { req, user: req.user, route: 'POST /api/ops/reservations/:id/actions/edit-dates' }
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post('/:id/actions/edit-guest-contact', async (req, res) => {
  try {
    const data = await editGuestContact({
      bookingId: req.params.id,
      firstName: req.body?.firstName,
      lastName: req.body?.lastName,
      email: req.body?.email,
      phone: req.body?.phone,
      ctx: { req, user: req.user, route: 'POST /api/ops/reservations/:id/actions/edit-guest-contact' }
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post('/:id/actions/add-note', async (req, res) => {
  try {
    const data = await addReservationNote({
      bookingId: req.params.id,
      content: req.body?.content,
      metadata: req.body?.metadata || {},
      ctx: { req, user: req.user, route: 'POST /api/ops/reservations/:id/actions/add-note' }
    });
    return res.json({ success: true, data });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

/* ------------------------------------------------------------------ *
 * Reservation credit requests (Batch 3): OPS approval + denial.
 * Gated by RESERVATION_CREDIT_APPROVAL_ENABLED (default off) and fail-closed
 * unless the active MongoDB deployment supports transactions.
 * ------------------------------------------------------------------ */

async function requireCreditApprovalActivation(res) {
  if (!featureFlags.isReservationCreditApprovalEnabled()) {
    res.status(404).json({ success: false, message: 'Not found' });
    return false;
  }
  if (!(await canUseMongoTransactions())) {
    res.status(503).json({
      success: false,
      code: 'CREDIT_APPROVAL_REQUIRES_TRANSACTIONS',
      message: 'Reservation credit approval is unavailable because MongoDB transactions are not supported.'
    });
    return false;
  }
  return true;
}

function sofiaDayOrNull(value) {
  return value ? formatSofiaDateOnly(value) : null;
}

function mapCreditRequestListItem(r, booking = null) {
  const execution = r.execution && typeof r.execution === 'object' ? r.execution : null;
  return {
    id: String(r._id),
    bookingId: String(r.bookingId),
    requestType: r.requestType || 'credit',
    origin: r.origin || null,
    guestName: booking ? `${booking.guestInfo?.firstName || ''} ${booking.guestInfo?.lastName || ''}`.trim() : null,
    stay: booking ? { checkIn: sofiaDayOrNull(booking.checkIn), checkOut: sofiaDayOrNull(booking.checkOut) } : null,
    requestedDates: r.requestType === 'date_change'
      ? { checkIn: sofiaDayOrNull(r.requestedCheckIn), checkOut: sofiaDayOrNull(r.requestedCheckOut) }
      : null,
    destinationKey: r.destinationKey,
    status: r.status,
    requestedAt: r.requestedAt,
    reasonCode: r.reasonCode,
    reasonNote: r.reasonNote,
    decidedAt: r.decidedAt || null,
    decisionReason: r.decisionReason || null,
    // Persisted approval amounts + execution state (recovery visibility).
    approvedAmounts: execution?.approvedBreakdown
      ? {
          newCreditCents: Number(execution.approvedBreakdown.newCreditCents) || 0,
          restorationCents: Number(execution.approvedBreakdown.restorationCents) || 0,
          totalRecoverableCents: Number(execution.approvedBreakdown.totalRecoverableCents) || 0
        }
      : null,
    executionPhase: execution?.phase || null,
    blockedCode: execution?.blockedCode || null,
    processing: {
      owner: r.processingOwner || null,
      claimedAt: r.processingClaimedAt || null,
      leaseExpiresAt: r.processingLeaseExpiresAt || null,
      fence: Number.isFinite(Number(r.processingFence)) ? Number(r.processingFence) : null
    }
  };
}

/** Date change requests are gated by the winter choices flag only. */
async function loadDateChangeRequest(req, res) {
  const request = await ReservationCreditRequest.findById(req.params.id).select('requestType').lean();
  if (!request || request.requestType !== 'date_change') return null;
  if (!featureFlags.isValleyWinterChoicesEnabled()) {
    res.status(404).json({ success: false, message: 'Not found' });
    return false;
  }
  return request;
}

function sendDateChangeResult(res, result, okStatus) {
  if (!result.ok) {
    const status = result.code === 'REQUEST_NOT_FOUND' ? 404 : 409;
    return res.status(status).json({ success: false, code: result.code, status: result.status || null });
  }
  return res.json({
    success: true,
    data: { status: result.request?.status || okStatus, notification: result.notification || null }
  });
}

router.get('/credit-requests/:id', validateId('id'), async (req, res) => {
  try {
    requirePermission({ role: req.user?.role, action: ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_READ });
    const dateChange = await loadDateChangeRequest(req, res);
    if (dateChange === false) return;
    if (dateChange) {
      const request = await ReservationCreditRequest.findById(req.params.id).lean();
      const detail = await winterChoices.getDateChangeDetail(request);
      return res.json({
        success: true,
        data: {
          id: String(request._id),
          requestType: 'date_change',
          origin: request.origin || null,
          status: request.status,
          requestedAt: request.requestedAt,
          decidedAt: request.decidedAt || null,
          decisionNotification: request.decisionNotification || null,
          booking: detail
            ? { id: String(request.bookingId), guestName: detail.guest.name, guestEmail: detail.guest.email, status: detail.bookingStatus }
            : null,
          dateChange: detail
        }
      });
    }
    if (!(await requireCreditApprovalActivation(res))) return;
    const request = await ReservationCreditRequest.findById(req.params.id).lean();
    if (!request) return res.status(404).json({ success: false, message: 'Credit request not found' });
    const booking = await Booking.findById(request.bookingId).lean();
    const stayForOps = await winterChoices.describeStayForOps(booking);
    const reval = booking ? await revalidateForApproval({ requestId: request._id }) : { ok: false };
    const financial = reval?.eligibility?.financial || null;
    const execution = request.execution && typeof request.execution === 'object' ? request.execution : null;
    return res.json({
      success: true,
      data: {
        id: String(request._id),
        requestType: 'credit',
        origin: request.origin || null,
        status: request.status,
        destinationKey: request.destinationKey,
        reasonCode: request.reasonCode,
        reasonNote: request.reasonNote,
        requestedAt: request.requestedAt,
        booking: booking
          ? {
              id: String(booking._id),
              checkIn: booking.checkIn,
              checkOut: booking.checkOut,
              status: booking.status,
              guestName: `${booking.guestInfo?.firstName || ''} ${booking.guestInfo?.lastName || ''}`.trim(),
              guestFirstName: booking.guestInfo?.firstName || null,
              guestEmail: booking.guestInfo?.email || null,
              propertyName: stayForOps.propertyName,
              nights: stayForOps.nights,
              // Sofia calendar days for display.
              stay: { checkIn: sofiaDayOrNull(booking.checkIn), checkOut: sofiaDayOrNull(booking.checkOut) }
            }
          : null,
        eligibility: reval?.eligibility
          ? { eligible: reval.ok, reasons: reval.eligibility.blockingReasons || [] }
          : { eligible: false, reasons: ['RESERVATION_NOT_FOUND'] },
        recoverable: financial
          ? {
              newCreditCents: financial.newCreditCents || 0,
              restorationCents: financial.restorationCents || 0,
              totalRecoverableCents: financial.totalRecoverableCents || 0
            }
          : { newCreditCents: 0, restorationCents: 0, totalRecoverableCents: 0 },
        // Persisted approval decision + durable execution state.
        approvedAmounts: execution?.approvedBreakdown
          ? {
              newCreditCents: Number(execution.approvedBreakdown.newCreditCents) || 0,
              restorationCents: Number(execution.approvedBreakdown.restorationCents) || 0,
              totalRecoverableCents: Number(execution.approvedBreakdown.totalRecoverableCents) || 0
            }
          : null,
        execution: execution
          ? {
              phase: execution.phase || null,
              blockedCode: execution.blockedCode || null,
              blockedAt: execution.blockedAt || null,
              cancelledAt: execution.cancelledAt || null,
              settlementOutcome: execution.settlementOutcome || null,
              compensationVoucherCode: execution.compensationVoucherCode || null,
              voidedInstallmentIds: execution.voidedInstallmentIds || [],
              restoration: execution.restoration || null,
              notification: execution.notification
                ? {
                    status: execution.notification.status || null,
                    sentAt: execution.notification.sentAt || null
                  }
                : null
            }
          : null,
        processing: {
          owner: request.processingOwner || null,
          claimedAt: request.processingClaimedAt || null,
          leaseExpiresAt: request.processingLeaseExpiresAt || null,
          fence: Number.isFinite(Number(request.processingFence)) ? Number(request.processingFence) : null
        }
      }
    });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post('/credit-requests/:id/recover', validateId('id'), async (req, res) => {
  try {
    requirePermission({ role: req.user?.role, action: ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_RESOLVE });
    if (!(await requireCreditApprovalActivation(res))) return;
    const request = await ReservationCreditRequest.findById(req.params.id).lean();
    if (!request) return res.status(404).json({ success: false, message: 'Credit request not found' });
    if (request.status !== 'processing') {
      return res.status(409).json({
        success: false,
        code: 'NOT_RECOVERABLE',
        status: request.status,
        message: 'Only a processing request with durable execution progress can be recovered.'
      });
    }
    // Execute the recovery: acquire the expired lease with a fresh fence AND
    // resume the interrupted conversion (restoration / cancellation /
    // finalization / notification), not merely take over the lease.
    const result = await approveReservationCreditRequest({
      requestId: req.params.id,
      ctx: {
        actorId: req.user?.id || req.user?.email || 'ops',
        user: req.user,
        req,
        reason: req.body?.reason || null
      }
    });
    if (!result.ok) {
      const status = result.code === 'REQUEST_NOT_FOUND' ? 404 : 409;
      return res.status(status).json({
        success: false,
        code: result.code,
        reasons: result.reasons || [],
        status: result.status || null
      });
    }
    return res.json({
      success: true,
      data: {
        status: result.request?.status || 'approved',
        recovered: true
      }
    });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

router.post('/credit-requests/:id/approve', validateId('id'), async (req, res) => {
  try {
    requirePermission({ role: req.user?.role, action: ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_RESOLVE });
    const dateChange = await loadDateChangeRequest(req, res);
    if (dateChange === false) return;
    if (dateChange) {
      const result = await winterChoices.approveDateChange({
        requestId: req.params.id,
        ctx: { actorId: req.user?.id || req.user?.email || 'ops', user: req.user, req, reason: req.body?.reason || null }
      });
      return sendDateChangeResult(res, result, 'approved');
    }
    if (!(await requireCreditApprovalActivation(res))) return;
    const result = await approveReservationCreditRequest({
      requestId: req.params.id,
      ctx: {
        actorId: req.user?.id || req.user?.email || 'ops',
        user: req.user,
        req,
        reason: req.body?.reason || null
      }
    });
    if (!result.ok) {
      const status = result.code === 'REQUEST_NOT_FOUND' ? 404 : 409;
      return res.status(status).json({ success: false, code: result.code, reasons: result.reasons || [] });
    }
    return res.json({ success: true, data: { status: result.request?.status || 'approved' } });
  } catch (error) {
    if (error instanceof ReservationCreditApprovalError) {
      return res.status(409).json({ success: false, code: error.code, message: error.message });
    }
    return handleDomainError(res, error);
  }
});

router.post('/credit-requests/:id/deny', validateId('id'), async (req, res) => {
  try {
    requirePermission({ role: req.user?.role, action: ACTIONS.OPS_RESERVATION_CREDIT_REQUEST_RESOLVE });
    const dateChange = await loadDateChangeRequest(req, res);
    if (dateChange === false) return;
    if (dateChange) {
      const result = await winterChoices.denyDateChange({
        requestId: req.params.id,
        ctx: { actorId: req.user?.id || req.user?.email || 'ops', user: req.user, req, reason: req.body?.reason || null }
      });
      return sendDateChangeResult(res, result, 'denied');
    }
    if (!(await requireCreditApprovalActivation(res))) return;
    const result = await denyReservationCreditRequest({
      requestId: req.params.id,
      ctx: {
        actorId: req.user?.id || req.user?.email || 'ops',
        user: req.user,
        req,
        reason: req.body?.reason || null
      }
    });
    if (!result.ok) {
      const status = result.code === 'REQUEST_NOT_FOUND' ? 404 : 409;
      return res.status(status).json({ success: false, code: result.code });
    }
    return res.json({ success: true, data: { status: result.request?.status || 'denied' } });
  } catch (error) {
    return handleDomainError(res, error);
  }
});

module.exports = router;
