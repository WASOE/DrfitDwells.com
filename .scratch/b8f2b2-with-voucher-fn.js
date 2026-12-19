/**
 * B8F2B2 — Voucher-aware resource bundle preparation.
 * Sibling of prepareCheckoutResourceBundle; does not alter the non-voucher path.
 *
 * @param {{ checkoutId: string }} input
 * @param {object} [deps]
 */
async function prepareCheckoutResourceBundleWithVoucher(input = {}, deps = {}) {
  const clock = resolveClock(deps);
  const checkoutIdRaw = input.checkoutId;
  if (!nonEmptyString(checkoutIdRaw)) {
    throw new CheckoutResourceBundleError(
      'RESOURCE_BUNDLE_INVALID_INPUT',
      'checkoutId is required'
    );
  }
  const checkoutId = String(checkoutIdRaw).trim();

  const hashFn = getHashFn(deps);
  const fenceService = getFenceService(deps);
  const accommodationService = getAccommodationService(deps);
  const facilityService = getFacilityService(deps);
  const voucherService = getVoucherAttemptService(deps);

  const acquireFence =
    typeof deps.acquireCheckoutResourceAttemptFence === 'function'
      ? deps.acquireCheckoutResourceAttemptFence
      : fenceService.acquireCheckoutResourceAttemptFence.bind(fenceService);
  const releaseFence =
    typeof deps.releaseCheckoutResourceAttemptFence === 'function'
      ? deps.releaseCheckoutResourceAttemptFence
      : fenceService.releaseCheckoutResourceAttemptFence.bind(fenceService);
  const acquireAccommodation =
    typeof deps.acquireAccommodationCheckoutHold === 'function'
      ? deps.acquireAccommodationCheckoutHold
      : accommodationService.acquireAccommodationCheckoutHold.bind(accommodationService);
  const assertAccommodation =
    typeof deps.assertAccommodationCheckoutHoldActive === 'function'
      ? deps.assertAccommodationCheckoutHoldActive
      : accommodationService.assertAccommodationCheckoutHoldActive.bind(
          accommodationService
        );
  const acquireFacilities =
    typeof deps.acquireFacilityHolds === 'function'
      ? deps.acquireFacilityHolds
      : facilityService.acquireFacilityHolds.bind(facilityService);
  const assertFacilities =
    typeof deps.assertFacilityHoldsActive === 'function'
      ? deps.assertFacilityHoldsActive
      : facilityService.assertFacilityHoldsActive.bind(facilityService);
  const clearMarkers =
    typeof deps.clearFacilityAcquisitionMarkers === 'function'
      ? deps.clearFacilityAcquisitionMarkers
      : facilityService.clearFacilityAcquisitionMarkers.bind(facilityService);
  const assertNoMarkers =
    typeof deps.assertNoFacilityAcquisitionMarkers === 'function'
      ? deps.assertNoFacilityAcquisitionMarkers
      : facilityService.assertNoFacilityAcquisitionMarkers.bind(facilityService);
  const reserveVoucher =
    typeof deps.reserveExactVoucherAmountForAttempt === 'function'
      ? deps.reserveExactVoucherAmountForAttempt
      : voucherService.reserveExactVoucherAmountForAttempt.bind(voucherService);
  const assertVoucherActive =
    typeof deps.assertAttemptVoucherReservationActive === 'function'
      ? deps.assertAttemptVoucherReservationActive
      : voucherService.assertAttemptVoucherReservationActive.bind(voucherService);
  const sealVoucher =
    typeof deps.sealAttemptVoucherReservation === 'function'
      ? deps.sealAttemptVoucherReservation
      : voucherService.sealAttemptVoucherReservation.bind(voucherService);

  // --- Phase: pre-fence validation ---
  let session = await loadSession(checkoutId, deps);
  const attemptStartedAt = clock();
  assertSessionEligible(session, attemptStartedAt, { allowVoucher: true });
  const { snapshot, quoteSnapshotHash: H0 } = assertSnapshotAndHash(session, hashFn);
  let voucherContract = assertVoucherSnapshotContract(session, snapshot);
  const classification = classifyQuoteSnapshot(snapshot);
  normalizeFacilitySelectionsFromSnapshot(snapshot, checkoutId);

  const sessionExp = assertValidSessionExpiryField(session);
  const ttlMs = defaultFenceService.DEFAULT_RESOURCE_BUNDLE_TTL_MS;
  const rawBundleValidUntil = new Date(attemptStartedAt.getTime() + ttlMs);
  const bundleValidUntil = sessionExp
    ? new Date(Math.min(rawBundleValidUntil.getTime(), sessionExp.getTime()))
    : rawBundleValidUntil;

  if (
    bundleValidUntil.getTime() - attemptStartedAt.getTime() <
    DEFAULT_RESOURCE_BUNDLE_MINIMUM_REMAINING_MS
  ) {
    throw new CheckoutResourceBundleError(
      'RESOURCE_BUNDLE_LEASE_TOO_SHORT',
      'Less than 60 seconds of usable bundle lifetime remains',
      { attemptStartedAt, bundleValidUntil }
    );
  }

  let fence;
  try {
    fence = await acquireFence(
      {
        checkoutId,
        quoteSnapshotHash: H0,
        bundleValidUntil
      },
      { ...deps, now: clock() }
    );
  } catch (err) {
    throw mapThrownError(err);
  }

  const fenceCtx = {
    checkoutId,
    attemptId: fence.attemptId,
    generation: fence.generation
  };

  let accommodationAcquired = false;
  let acquiredAccommodation = null;
  let facilityAcquireResult = null;
  let facilitySelections = null;
  let voucherReserved = false;
  let voucherReserveResult = null;
  let facilityMarkersCleared = false;
  let voucherSealed = false;
  let sealedVoucherResult = null;
  let fenceReleaseAttempted = false;

  async function handleVoucherAwareFailure(rawErr) {
    const mapped =
      rawErr instanceof CheckoutResourceBundleError
        ? rawErr
        : mapVoucherThrownError(rawErr);

    if (fenceReleaseAttempted) {
      throw mapped;
    }

    // After seal: keep sealed voucher + facilities + accommodation; fail fence if owned.
    if (voucherSealed) {
      if (
        mapped.code === 'RESOURCE_BUNDLE_MARKER_CLEAR_INCOMPLETE' ||
        mapped.code === 'RESOURCE_BUNDLE_COMPENSATION_INCOMPLETE' ||
        mapped.code === 'VOUCHER_MARKER_CLEAR_INCOMPLETE' ||
        mapped.code === 'VOUCHER_COMPENSATION_INCOMPLETE'
      ) {
        try {
          await annotateFenceSafe(fenceCtx, mapped.code, deps, clock);
        } catch (annotateErr) {
          if (annotateErr.code === 'RESOURCE_BUNDLE_FENCE_LOST') throw annotateErr;
        }
        throw mapped;
      }
      try {
        await failFenceSafe(null, fenceCtx, mapped.code, deps, clock);
      } catch (fenceErr) {
        if (fenceErr.code === 'RESOURCE_BUNDLE_FENCE_LOST') throw fenceErr;
      }
      throw mapped;
    }

    // After facility markers cleared, seal incomplete / marker-clear incomplete:
    // keep resources and voucher reservation; annotate; leave fence open.
    if (facilityMarkersCleared) {
      try {
        await annotateFenceSafe(
          fenceCtx,
          mapped.code === 'RESOURCE_BUNDLE_FENCE_LOST'
            ? 'RESOURCE_BUNDLE_COMPENSATION_INCOMPLETE'
            : mapped.code || 'RESOURCE_BUNDLE_MARKER_CLEAR_INCOMPLETE',
          deps,
          clock
        );
      } catch (annotateErr) {
        if (annotateErr.code === 'RESOURCE_BUNDLE_FENCE_LOST') throw annotateErr;
      }
      throw mapped;
    }

    // After voucher reserved, before facility marker clear.
    if (voucherReserved) {
      try {
        await assertExactFence(fenceCtx, H0, deps, clock);
      } catch (fenceErr) {
        const fenceMapped = mapThrownError(fenceErr);
        if (fenceMapped.code === 'RESOURCE_BUNDLE_FENCE_LOST') {
          throw fenceMapped;
        }
        throw fenceMapped;
      }

      let voucherCompOk = false;
      let facilityCompOk = false;
      try {
        await releaseCurrentAttemptVoucherNoFenceFail({
          checkoutId,
          attemptId: fenceCtx.attemptId,
          quoteSnapshotHash: H0,
          deps,
          clock
        });
        await assertNoCurrentAttemptVoucherMarkersSafe({
          checkoutId,
          attemptId: fenceCtx.attemptId,
          deps,
          clock
        });
        voucherCompOk = true;
      } catch (voucherCompErr) {
        voucherCompOk = false;
        void voucherCompErr;
      }

      let facilityComp;
      try {
        facilityComp = await compensateCurrentAttemptFacilities(
          fenceCtx.checkoutId,
          fenceCtx.attemptId,
          deps,
          clock
        );
        facilityCompOk = facilityComp.ok === true;
      } catch (facCompErr) {
        facilityCompOk = false;
        void facCompErr;
      }

      if (!voucherCompOk || !facilityCompOk) {
        try {
          await annotateFenceSafe(
            fenceCtx,
            'RESOURCE_BUNDLE_COMPENSATION_INCOMPLETE',
            deps,
            clock
          );
        } catch (annotateErr) {
          if (annotateErr.code === 'RESOURCE_BUNDLE_FENCE_LOST') throw annotateErr;
        }
        throw new CheckoutResourceBundleError(
          'RESOURCE_BUNDLE_COMPENSATION_INCOMPLETE',
          'Voucher and/or facility compensation incomplete after reserve',
          {
            voucherCompOk,
            facilityCompOk,
            remainingHoldIds: facilityComp?.remainingHoldIds || [],
            originalCode: mapped.code
          }
        );
      }

      await failFenceSafe(null, fenceCtx, mapped.code, deps, clock);
      throw mapped;
    }

    // Before voucher reservation: A2 pre-clear facility compensation.
    await handlePreClearFailure({
      err: mapped,
      fenceCtx,
      hash: H0,
      accommodationAcquired,
      deps,
      clock
    });
  }

  try {
    // Re-read under fence
    session = await loadSession(checkoutId, deps);
    assertSessionEligible(session, clock(), { bundleValidUntil, allowVoucher: true });
    const revalidated = assertSnapshotAndHash(session, hashFn);
    if (revalidated.quoteSnapshotHash !== H0) {
      throw new CheckoutResourceBundleError(
        'SNAPSHOT_HASH_MISMATCH',
        'quoteSnapshotHash changed under the resource fence before mutation'
      );
    }
    voucherContract = assertVoucherSnapshotContract(session, revalidated.snapshot);
    const reclass = classifyQuoteSnapshot(revalidated.snapshot);
    if (reclass.bookingContext !== classification.bookingContext) {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_SNAPSHOT_INTEGRITY',
        'Quote classification changed under the resource fence'
      );
    }

    if (typeof deps.beforeAccommodationAcquire === 'function') {
      await deps.beforeAccommodationAcquire({ checkoutId, fenceCtx, H0, bundleValidUntil });
    }

    const accInput = buildAccommodationInput(
      checkoutId,
      revalidated.snapshot,
      classification,
      bundleValidUntil
    );
    try {
      acquiredAccommodation = await acquireAccommodation(accInput, {
        ...deps,
        now: clock()
      });
    } catch (accErr) {
      throw mapThrownError(accErr);
    }
    accommodationAcquired = true;

    await assertExactFence(fenceCtx, H0, deps, clock);

    if (typeof deps.beforeFacilityAcquire === 'function') {
      await deps.beforeFacilityAcquire({
        checkoutId,
        fenceCtx,
        H0,
        bundleValidUntil,
        acquiredAccommodation
      });
    }

    facilitySelections = normalizeFacilitySelectionsFromSnapshot(
      revalidated.snapshot,
      checkoutId
    );

    try {
      facilityAcquireResult = await acquireFacilities(facilitySelections, {
        ...deps,
        checkoutSessionId: checkoutId,
        acquisitionAttemptId: fenceCtx.attemptId,
        quoteSnapshotHash: H0,
        holdExpiresAt: bundleValidUntil,
        now: clock()
      });
    } catch (facErr) {
      if (isFenceLostError(facErr)) {
        throw mapThrownError(facErr);
      }
      if (
        facErr &&
        String(facErr.code) === 'FACILITY_HOLD_ACQUIRE_FAILED' &&
        /fence/i.test(String(facErr.message || ''))
      ) {
        throw new CheckoutResourceBundleError(
          'RESOURCE_BUNDLE_FENCE_LOST',
          facErr.message || 'Resource attempt fence was lost',
          facErr.details || null
        );
      }
      throw mapThrownError(facErr);
    }

    if (typeof deps.afterFacilityAcquire === 'function') {
      await deps.afterFacilityAcquire({
        checkoutId,
        fenceCtx,
        facilityAcquireResult
      });
    }

    const assertInput = {
      checkoutId,
      checkIn: accInput.checkIn,
      checkOut: accInput.checkOut
    };
    if (acquiredAccommodation.entityType === 'cabin') {
      assertInput.cabinId = acquiredAccommodation.cabinId;
    }
    if (Object.prototype.hasOwnProperty.call(acquiredAccommodation, 'unitId')) {
      assertInput.unitId = acquiredAccommodation.unitId;
    }

    let activeAccommodation;
    try {
      activeAccommodation = await assertAccommodation(assertInput, {
        ...deps,
        now: clock()
      });
    } catch (assertErr) {
      throw mapThrownError(assertErr);
    }
    compareAccommodationIdentity(acquiredAccommodation, activeAccommodation);
    assertAccommodationExpiryFloor(activeAccommodation, bundleValidUntil, clock());

    try {
      await assertFacilities(
        {
          checkoutSessionId: checkoutId,
          attemptId: fenceCtx.attemptId,
          selections: facilitySelections,
          bundleValidUntil,
          now: clock()
        },
        { ...deps, now: clock(), quoteSnapshotHash: H0 }
      );
    } catch (assertFacErr) {
      throw mapThrownError(assertFacErr);
    }

    await assertExactFence(fenceCtx, H0, deps, clock);

    if (typeof deps.beforeVoucherReserve === 'function') {
      await deps.beforeVoucherReserve({
        checkoutId,
        fenceCtx,
        H0,
        bundleValidUntil,
        voucherContract
      });
    }

    try {
      voucherReserveResult = await reserveVoucher(
        {
          checkoutId,
          acquisitionAttemptId: fenceCtx.attemptId,
          quoteSnapshotHash: H0,
          voucherCode: voucherContract.voucherCode,
          amountCents: voucherContract.voucherAppliedCents,
          currency: 'EUR'
        },
        { ...deps, now: clock() }
      );
    } catch (voucherErr) {
      throw mapVoucherThrownError(voucherErr);
    }
    voucherReserved = true;

    if (typeof deps.afterVoucherReserve === 'function') {
      await deps.afterVoucherReserve({
        checkoutId,
        fenceCtx,
        voucherReserveResult
      });
    }

    let voucherActive;
    try {
      voucherActive = await assertVoucherActive(
        {
          checkoutId,
          acquisitionAttemptId: fenceCtx.attemptId,
          quoteSnapshotHash: H0,
          redemptionId: voucherReserveResult.redemptionId
        },
        { ...deps, now: clock() }
      );
    } catch (activeErr) {
      throw mapVoucherThrownError(activeErr);
    }

    const liveRedemption = await GiftVoucherRedemption.findById(
      voucherReserveResult.redemptionId
    ).lean();
    if (!liveRedemption) {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_INTEGRITY',
        'Reserved voucher redemption missing after assert'
      );
    }
    if (String(liveRedemption.checkoutId || '') !== checkoutId) {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_VERIFICATION_FAILED',
        'Voucher redemption checkout mismatch'
      );
    }
    if (String(liveRedemption.quoteSnapshotHash || '') !== H0) {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_VERIFICATION_FAILED',
        'Voucher redemption quoteSnapshotHash mismatch'
      );
    }
    if (
      Number(liveRedemption.amountAppliedCents) !==
      Number(voucherContract.voucherAppliedCents)
    ) {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_VERIFICATION_FAILED',
        'Voucher redemption amount mismatch'
      );
    }
    if (String(liveRedemption.currency || '') !== 'EUR') {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_VERIFICATION_FAILED',
        'Voucher redemption currency mismatch'
      );
    }
    if (
      normalizeVoucherCodeInput(liveRedemption.voucherCode) !==
      voucherContract.voucherCode
    ) {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_VERIFICATION_FAILED',
        'Voucher redemption code mismatch'
      );
    }
    if (String(liveRedemption.reservationKey || '') !== String(voucherReserveResult.reservationKey || '')) {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_VERIFICATION_FAILED',
        'Voucher reservationKey mismatch'
      );
    }
    if (liveRedemption.status !== 'reserved') {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_VERIFICATION_FAILED',
        'Voucher redemption status is not reserved'
      );
    }
    const redExp = toInstant(liveRedemption.expiresAt);
    if (!redExp || redExp.getTime() < bundleValidUntil.getTime()) {
      throw new CheckoutResourceBundleError(
        'VOUCHER_RESERVATION_EXPIRY_TOO_SHORT',
        'Voucher expiry is below bundleValidUntil',
        { expiresAt: redExp, bundleValidUntil }
      );
    }
    void voucherActive;

    session = await loadSession(checkoutId, deps);
    assertSessionEligible(session, clock(), { bundleValidUntil, allowVoucher: true });
    const mid = assertSnapshotAndHash(session, hashFn);
    if (mid.quoteSnapshotHash !== H0) {
      throw new CheckoutResourceBundleError(
        'SNAPSHOT_HASH_MISMATCH',
        'quoteSnapshotHash changed after voucher reservation'
      );
    }
    voucherContract = assertVoucherSnapshotContract(session, mid.snapshot);

    if (session.voucherRedemptionId != null && session.voucherRedemptionId !== '') {
      if (String(session.voucherRedemptionId) !== String(voucherReserveResult.redemptionId)) {
        throw new CheckoutResourceBundleError(
          'VOUCHER_SESSION_CAS_CONFLICT',
          'CheckoutSession.voucherRedemptionId differs from the reserved redemption',
          {
            sessionRedemptionId: String(session.voucherRedemptionId),
            reservedRedemptionId: String(voucherReserveResult.redemptionId)
          }
        );
      }
    }

    if (typeof deps.beforeMarkerClear === 'function') {
      await deps.beforeMarkerClear({ checkoutId, fenceCtx, H0 });
    }

    facilityMarkersCleared = true;
    let clearResult;
    try {
      clearResult = await clearMarkers(
        { checkoutSessionId: checkoutId, attemptId: fenceCtx.attemptId },
        { ...deps, quoteSnapshotHash: H0, now: clock() }
      );
    } catch (clearErr) {
      throw mapThrownError(clearErr);
    }
    if (!clearResult || clearResult.ok !== true) {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_MARKER_CLEAR_INCOMPLETE',
        'Facility acquisition markers were not fully cleared',
        { remainingHoldIds: clearResult?.remainingHoldIds || [] }
      );
    }

    try {
      await assertNoMarkers(
        { checkoutSessionId: checkoutId, attemptId: fenceCtx.attemptId },
        deps
      );
    } catch (noMarkErr) {
      throw mapThrownError(noMarkErr);
    }

    await assertExactFence(fenceCtx, H0, deps, clock);
    session = await loadSession(checkoutId, deps);
    assertSessionEligible(session, clock(), { bundleValidUntil, allowVoucher: true });
    const postClear = assertSnapshotAndHash(session, hashFn);
    if (postClear.quoteSnapshotHash !== H0) {
      throw new CheckoutResourceBundleError(
        'SNAPSHOT_HASH_MISMATCH',
        'quoteSnapshotHash changed after facility marker clearing'
      );
    }

    if (typeof deps.beforeVoucherSeal === 'function') {
      await deps.beforeVoucherSeal({
        checkoutId,
        fenceCtx,
        redemptionId: voucherReserveResult.redemptionId
      });
    }

    try {
      sealedVoucherResult = await sealVoucher(
        {
          checkoutId,
          acquisitionAttemptId: fenceCtx.attemptId,
          quoteSnapshotHash: H0,
          redemptionId: voucherReserveResult.redemptionId
        },
        { ...deps, now: clock() }
      );
    } catch (sealErr) {
      throw mapVoucherThrownError(sealErr);
    }
    voucherSealed = true;

    if (typeof deps.afterVoucherSeal === 'function') {
      await deps.afterVoucherSeal({
        checkoutId,
        fenceCtx,
        sealedVoucherResult
      });
    }

    try {
      await assertNoCurrentAttemptVoucherMarkersSafe({
        checkoutId,
        attemptId: fenceCtx.attemptId,
        deps,
        clock
      });
    } catch (voucherMarkErr) {
      throw mapVoucherThrownError(voucherMarkErr);
    }

    // Final re-verify accommodation, facilities, sealed voucher, session/hash, lease.
    let finalAccommodation;
    try {
      finalAccommodation = await assertAccommodation(assertInput, {
        ...deps,
        now: clock()
      });
    } catch (assertErr) {
      throw mapThrownError(assertErr);
    }
    compareAccommodationIdentity(acquiredAccommodation, finalAccommodation);
    assertAccommodationExpiryFloor(finalAccommodation, bundleValidUntil, clock());

    try {
      await assertFacilities(
        {
          checkoutSessionId: checkoutId,
          attemptId: fenceCtx.attemptId,
          selections: facilitySelections,
          bundleValidUntil,
          now: clock()
        },
        { ...deps, now: clock(), quoteSnapshotHash: H0 }
      );
    } catch (assertFacErr) {
      throw mapThrownError(assertFacErr);
    }

    const sealedProof = await assertExactSealedVoucherState({
      checkoutId,
      attemptId: fenceCtx.attemptId,
      quoteSnapshotHash: H0,
      redemptionId: voucherReserveResult.redemptionId,
      voucherContract,
      bundleValidUntil,
      deps,
      clock
    });

    if (typeof deps.beforeFinalSessionCheck === 'function') {
      await deps.beforeFinalSessionCheck({ checkoutId, fenceCtx, H0, bundleValidUntil });
    }

    session = await loadSession(checkoutId, deps);
    assertSessionEligible(session, clock(), { bundleValidUntil, allowVoucher: true });
    const finalSnap = assertSnapshotAndHash(session, hashFn);
    if (finalSnap.quoteSnapshotHash !== H0) {
      throw new CheckoutResourceBundleError(
        'SNAPSHOT_HASH_MISMATCH',
        'quoteSnapshotHash changed after voucher seal'
      );
    }
    voucherContract = assertVoucherSnapshotContract(session, finalSnap.snapshot);

    if (typeof deps.beforeFenceRelease === 'function') {
      await deps.beforeFenceRelease({ checkoutId, fenceCtx, H0 });
    }

    const remainingLeaseMs = bundleValidUntil.getTime() - clock().getTime();
    if (remainingLeaseMs < DEFAULT_RESOURCE_BUNDLE_MINIMUM_REMAINING_MS) {
      throw new CheckoutResourceBundleError(
        'RESOURCE_BUNDLE_LEASE_TOO_SHORT',
        'Less than 60 seconds of usable bundle lifetime remains before release',
        { remainingLeaseMs, bundleValidUntil }
      );
    }

    fenceReleaseAttempted = true;
    try {
      await releaseFence(
        { checkoutId, attemptId: fenceCtx.attemptId },
        { ...deps, now: clock() }
      );
    } catch (releaseErr) {
      throw mapThrownError(releaseErr);
    }

    const outcomes = facilityAcquireResult?.outcomes || [];
    const holds = facilityAcquireResult?.holds || [];
    const facilities = holds.map((hold, idx) => mapFacilityHoldDto(hold, outcomes[idx]));

    const voucherCoverage = {
      totalValueCents: voucherContract.totalValueCents,
      voucherAppliedCents: voucherContract.voucherAppliedCents,
      fullVoucherCoverage: voucherContract.fullVoucherCoverage
    };
    voucherCoverage[FIELD_REMAINING_DUE_CENTS] = voucherContract.remainingDueCents;

    return {
      checkoutId,
      quoteSnapshotHash: H0,
      bookingContext: classification.bookingContext,
      attemptId: fenceCtx.attemptId,
      generation: fenceCtx.generation,
      bundleValidUntil,
      remainingLeaseMs,
      accommodation: acquiredAccommodation,
      facilities,
      voucher: {
        redemptionId: String(sealedProof.redemption._id),
        giftVoucherId: String(sealedProof.redemption.giftVoucherId),
        operationId: String(sealedProof.redemption.operationId),
        reservationKey: String(sealedProof.redemption.reservationKey),
        voucherCode: normalizeVoucherCodeInput(sealedProof.redemption.voucherCode),
        amountAppliedCents: Number(sealedProof.redemption.amountAppliedCents),
        currency: String(sealedProof.redemption.currency || 'EUR'),
        status: String(sealedProof.redemption.status),
        expiresAt: toIso(sealedProof.redemption.expiresAt),
        outcome: voucherReserveResult.outcome || sealedVoucherResult?.outcome || null,
        sealed: true
      },
      voucherCoverage,
      resourceBundleReady: true
    };
  } catch (err) {
    await handleVoucherAwareFailure(err);
  }
}
