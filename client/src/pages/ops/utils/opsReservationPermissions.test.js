import { describe, expect, it } from 'vitest';
import {
  canCancelReservation,
  canCreateManualReservation,
  canMarkCashRefunded,
  canMoveUnit,
  canReassignReservation,
  canResolveCancellationSettlement,
  canReassignAcrossTypes,
  OPS_RESERVATION_ACTIONS,
  showCompletedNotCancellableMessage
} from './opsReservationPermissions';

const adminSession = {
  authenticated: true,
  role: 'admin',
  actions: [
    OPS_RESERVATION_ACTIONS.MANUAL_CREATE,
    OPS_RESERVATION_ACTIONS.CANCEL,
    OPS_RESERVATION_ACTIONS.REASSIGN
  ]
};

const operatorSession = {
  authenticated: true,
  role: 'operator',
  actions: ['ops.reservation.confirm', 'ops.reservation.edit_dates']
};

describe('opsReservationPermissions', () => {
  it('exposes manual creation only when the session includes the action', () => {
    expect(canCreateManualReservation(adminSession)).toBe(true);
    expect(canCreateManualReservation(operatorSession)).toBe(false);
  });

  it('shows cancel for admin session with cancel action and confirmed booking', () => {
    expect(canCancelReservation(adminSession, 'confirmed')).toBe(true);
  });

  it('hides cancel for operator session without cancel action', () => {
    expect(canCancelReservation(operatorSession, 'confirmed')).toBe(false);
  });

  it('hides cancel for admin session with completed booking', () => {
    expect(canCancelReservation(adminSession, 'completed')).toBe(false);
    expect(showCompletedNotCancellableMessage(adminSession, 'completed')).toBe(true);
  });

  it('hides cancel for cancelled booking', () => {
    expect(canCancelReservation(adminSession, 'cancelled')).toBe(false);
  });

  it('allows reassign only when session includes reassign action', () => {
    expect(canReassignReservation(adminSession)).toBe(true);
    expect(canReassignReservation(operatorSession)).toBe(false);
  });

  it('Move Unit only for allocated multi pending/confirmed with reassign action', () => {
    const multi = {
      cabinId: null,
      cabinTypeId: 't1',
      unitId: 'u1'
    };
    const single = { cabinId: 'c1', cabinTypeId: null, unitId: null };
    expect(canMoveUnit(adminSession, 'confirmed', multi)).toBe(true);
    expect(canMoveUnit(adminSession, 'pending', multi)).toBe(true);
    expect(canMoveUnit(adminSession, 'in_house', multi)).toBe(false);
    expect(canMoveUnit(operatorSession, 'confirmed', multi)).toBe(false);
    expect(canMoveUnit(adminSession, 'confirmed', single)).toBe(false);
    expect(canReassignAcrossTypes(adminSession, 'confirmed', single)).toBe(true);
    expect(canReassignAcrossTypes(adminSession, 'pending', multi)).toBe(true);
    expect(canReassignAcrossTypes(adminSession, 'in_house', multi)).toBe(false);
    expect(canReassignAcrossTypes(operatorSession, 'confirmed', single)).toBe(false);
    expect(canReassignAcrossTypes(adminSession, 'confirmed', { cabinId: null, cabinTypeId: 't1', unitId: null })).toBe(false);
  });

  it('allows settlement resolve only with cancel action on cancelled booking', () => {
    expect(canResolveCancellationSettlement(adminSession, 'cancelled', { outcome: 'resolution_pending' })).toBe(
      true
    );
    expect(canResolveCancellationSettlement(operatorSession, 'cancelled', { outcome: 'resolution_pending' })).toBe(
      false
    );
    expect(canResolveCancellationSettlement(adminSession, 'confirmed', null)).toBe(false);
  });

  it('allows mark cash refunded only with cancel action and pending refund outcome', () => {
    expect(
      canMarkCashRefunded(adminSession, 'cancelled', { outcome: 'cash_refund_pending' })
    ).toBe(true);
    expect(canMarkCashRefunded(operatorSession, 'cancelled', { outcome: 'cash_refund_pending' })).toBe(
      false
    );
  });
});
