import type { UserRole } from '../../types/express.js';
import { Errors } from '../../utils/errors.js';
import type { OrderStatus } from './order.model.js';

/**
 * Explicit, single-source-of-truth order state machine.
 *
 * Happy path: PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 * Cancellation rules:
 *   - Customer can cancel in PLACED or ACCEPTED.
 *   - Restaurant can cancel in PLACED, ACCEPTED, or READY.
 *   - Admin can cancel in PLACED, ACCEPTED, or READY.
 *   - Nobody can cancel once PICKED_UP, DELIVERED, or already CANCELLED.
 */
export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const ROLE_ALLOWED_TARGET_STATUSES: Record<UserRole, OrderStatus[]> = {
  customer: ['CANCELLED'],
  restaurant: ['ACCEPTED', 'READY', 'CANCELLED'],
  rider: ['PICKED_UP', 'DELIVERED'],
  admin: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
};

export function assertLegalTransition(from: OrderStatus, to: OrderStatus): void {
  const allowed = ALLOWED_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw Errors.conflict(
      'ILLEGAL_STATE_TRANSITION',
      `Cannot transition order from ${from} to ${to}. Allowed transitions: ${
        allowed.length > 0 ? allowed.join(', ') : 'none (terminal state)'
      }`,
      { from, to, allowed },
    );
  }
}

export function assertRoleCanTransition(
  role: UserRole,
  from: OrderStatus,
  to: OrderStatus,
): void {
  const allowedTargets = ROLE_ALLOWED_TARGET_STATUSES[role] ?? [];
  if (!allowedTargets.includes(to)) {
    throw Errors.forbidden(`Role '${role}' is not allowed to set order status to ${to}`);
  }

  // Extra cancellation rule: customers cannot cancel once food is READY
  if (role === 'customer' && to === 'CANCELLED' && from === 'READY') {
    throw Errors.conflict(
      'CANCELLATION_NOT_ALLOWED',
      'Customers cannot cancel an order once it is READY for pickup',
      { from, to },
    );
  }
}
