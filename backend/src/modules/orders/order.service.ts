import crypto from 'node:crypto';
import mongoose from 'mongoose';
import type { AuthPayload } from '../../types/express.js';
import { Errors } from '../../utils/errors.js';
import { eventBus } from '../../utils/eventBus.js';
import {
  estimateEtaMinutes,
  fromGeoPoint,
  haversineDistanceKm,
  toGeoPoint,
  type LatLng,
} from '../../utils/geo.js';
import { Restaurant } from '../eval/restaurant.model.js';
import { Rider } from '../riders/rider.model.js';
import { Order, type IOrder, type OrderStatus } from './order.model.js';
import { assertLegalTransition, assertRoleCanTransition } from './order.stateMachine.js';

export interface CreateOrderInput {
  restaurantId: string;
  items: Array<{ name: string; quantity: number; price: number }>;
  dropoffLocation: LatLng;
  pickupLocation?: LatLng;
  promisedPrepMinutes?: number;
  deliveryFee?: number;
  surgeMultiplier?: number;
  totalOverride?: number;
}

/**
 * Dependency hook registered by the dispatch module to avoid circular imports.
 * Ensures READY orders enqueue an async dispatch job instead of dispatching inline.
 */
type ReadyHook = (orderId: string) => Promise<void>;
type CancelHook = (orderId: string, reason?: string) => Promise<void>;

let onOrderReadyHook: ReadyHook | null = null;
let onOrderCancelledHook: CancelHook | null = null;

export function registerOrderLifecycleHooks(hooks: {
  onReady?: ReadyHook;
  onCancelled?: CancelHook;
}) {
  if (hooks.onReady) onOrderReadyHook = hooks.onReady;
  if (hooks.onCancelled) onOrderCancelledHook = hooks.onCancelled;
}

export function serializeOrder(order: IOrder) {
  return {
    id: order._id.toString(),
    status: order.status,
    total: Number(order.total.toFixed(2)),
    subtotal: Number(order.subtotal.toFixed(2)),
    deliveryFee: Number(order.deliveryFee.toFixed(2)),
    surgeMultiplier: order.surgeMultiplier,
    paymentStatus: order.paymentStatus,
    paymentId: order.paymentId,
    paidAt: order.paidAt,
    customerId: order.customerId.toString(),
    restaurantId: order.restaurantId.toString(),
    assignedRiderId: order.assignedRiderId ? order.assignedRiderId.toString() : null,
    activeOfferId: order.activeOfferId ? order.activeOfferId.toString() : null,
    batchId: order.batchId,
    items: order.items,
    pickupLocation: fromGeoPoint(order.pickupLocation),
    dropoffLocation: fromGeoPoint(order.dropoffLocation),
    etaMinutes: order.etaMinutes,
    estimatedDeliveryAt: order.estimatedDeliveryAt,
    promisedPrepMinutes: order.promisedPrepMinutes,
    dispatchAttempts: order.dispatchAttempts,
    lastDispatchError: order.lastDispatchError,
    statusHistory: order.statusHistory,
    placedAt: order.placedAt,
    acceptedAt: order.acceptedAt,
    readyAt: order.readyAt,
    assignedAt: order.assignedAt,
    pickedUpAt: order.pickedUpAt,
    deliveredAt: order.deliveredAt,
    cancelledAt: order.cancelledAt,
    cancellationReason: order.cancellationReason,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

function hashOrderPayload(input: CreateOrderInput): string {
  const canonical = JSON.stringify({
    restaurantId: input.restaurantId,
    items: input.items.map((i) => ({ name: i.name, quantity: i.quantity, price: i.price })),
    dropoffLocation: input.dropoffLocation,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export async function createOrder(
  customer: AuthPayload,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ order: IOrder; replayed: boolean }> {
  const requestHash = hashOrderPayload(input);

  // Fast path: check if an order already exists for (customerId, idempotencyKey)
  const existing = await Order.findOne({
    customerId: customer.userId,
    idempotencyKey,
  });
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw Errors.conflict(
        'IDEMPOTENCY_KEY_CONFLICT',
        'This Idempotency-Key was already used with a different order payload',
      );
    }
    return { order: existing, replayed: true };
  }

  // Resolve restaurant pickup location from MongoDB (never fabricate fallback coords)
  if (!mongoose.isValidObjectId(input.restaurantId)) {
    throw Errors.badRequest('restaurant_id must be a valid ID');
  }
  const restaurant = await Restaurant.findById(input.restaurantId).lean();
  let pickupCoords: LatLng | null = input.pickupLocation ?? null;
  if (restaurant) {
    pickupCoords = fromGeoPoint(restaurant.location) ?? pickupCoords;
  } else if (!pickupCoords) {
    throw Errors.notFound(`Restaurant ${input.restaurantId} not found`);
  }
  if (!pickupCoords) {
    throw Errors.badRequest('Restaurant has no valid pickup coordinates configured');
  }

  const subtotal = input.items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const surgeMultiplier = Math.max(1, Number((input.surgeMultiplier ?? 1).toFixed(2)));
  const deliveryFee =
    input.deliveryFee !== undefined
      ? Number(input.deliveryFee.toFixed(2))
      : Number((30 * surgeMultiplier).toFixed(2));
  const total =
    input.totalOverride !== undefined
      ? Number(input.totalOverride.toFixed(2))
      : Number((subtotal + deliveryFee).toFixed(2));

  const distanceKm = haversineDistanceKm(pickupCoords, input.dropoffLocation);
  const promisedPrepMinutes = input.promisedPrepMinutes ?? 15;
  const etaMinutes = estimateEtaMinutes(distanceKm, {
    surgeMultiplier,
    prepBufferMinutes: promisedPrepMinutes,
  });
  const estimatedDeliveryAt = new Date(Date.now() + etaMinutes * 60_000);

  try {
    const order = await Order.create({
      customerId: customer.userId,
      restaurantId: input.restaurantId,
      status: 'PLACED',
      paymentStatus: 'PENDING',
      items: input.items,
      subtotal,
      deliveryFee,
      surgeMultiplier,
      total,
      pickupLocation: toGeoPoint(pickupCoords),
      dropoffLocation: toGeoPoint(input.dropoffLocation),
      idempotencyKey,
      requestHash,
      etaMinutes,
      estimatedDeliveryAt,
      promisedPrepMinutes,
      placedAt: new Date(),
      statusHistory: [
        {
          status: 'PLACED',
          at: new Date(),
          actorId: customer.userId,
          actorRole: customer.role,
          note: 'Order placed by customer',
        },
      ],
    });

    eventBus.emitOrderEvent(order._id.toString(), 'order.created', {
      status: order.status,
      total: order.total,
      etaMinutes: order.etaMinutes,
      estimatedDeliveryAt: order.estimatedDeliveryAt,
      surgeMultiplier: order.surgeMultiplier,
    });

    return { order, replayed: false };
  } catch (err: unknown) {
    // Handle race condition: two identical POST /api/orders arrive at the exact same millisecond
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: number }).code === 11000
    ) {
      const raced = await Order.findOne({
        customerId: customer.userId,
        idempotencyKey,
      });
      if (raced) {
        if (raced.requestHash !== requestHash) {
          throw Errors.conflict(
            'IDEMPOTENCY_KEY_CONFLICT',
            'This Idempotency-Key was already used with a different order payload',
          );
        }
        return { order: raced, replayed: true };
      }
    }
    throw err;
  }
}

export async function transitionOrderStatus(
  orderId: string,
  targetStatus: OrderStatus,
  actor: AuthPayload,
  options: { note?: string; bypassPaymentCheck?: boolean; reason?: string } = {},
): Promise<IOrder> {
  const order = await Order.findById(orderId);
  if (!order) {
    throw Errors.notFound(`Order ${orderId} not found`);
  }

  // Ownership checks per role
  if (actor.role === 'customer' && order.customerId.toString() !== actor.userId) {
    throw Errors.forbidden('You can only access your own orders');
  }
  if (actor.role === 'restaurant' && order.restaurantId.toString() !== actor.userId) {
    throw Errors.forbidden('You can only update orders belonging to your restaurant');
  }
  if (actor.role === 'rider') {
    if (!order.assignedRiderId || order.assignedRiderId.toString() !== actor.userId) {
      throw Errors.forbidden('You can only update orders assigned to you');
    }
  }

  // Idempotent no-op? Reject illegal self-transition for state machine strictness
  assertLegalTransition(order.status, targetStatus);
  assertRoleCanTransition(actor.role, order.status, targetStatus);

  // M6 invariant: Order cannot move from PLACED -> ACCEPTED until payment succeeded
  if (targetStatus === 'ACCEPTED' && !options.bypassPaymentCheck && order.paymentStatus !== 'SUCCEEDED') {
    throw Errors.conflict(
      'PAYMENT_REQUIRED',
      'Order cannot be accepted until payment succeeds',
      { paymentStatus: order.paymentStatus },
    );
  }

  // Pickup requires an assigned rider
  if (targetStatus === 'PICKED_UP' && !order.assignedRiderId) {
    throw Errors.conflict(
      'RIDER_NOT_ASSIGNED',
      'Order cannot be marked PICKED_UP before a rider is assigned',
    );
  }

  const now = new Date();
  const updateSet: Record<string, unknown> = { status: targetStatus };

  if (targetStatus === 'ACCEPTED') updateSet.acceptedAt = now;
  if (targetStatus === 'READY') updateSet.readyAt = now;
  if (targetStatus === 'PICKED_UP') updateSet.pickedUpAt = now;
  if (targetStatus === 'DELIVERED') updateSet.deliveredAt = now;
  if (targetStatus === 'CANCELLED') {
    updateSet.cancelledAt = now;
    if (options.reason ?? options.note) {
      updateSet.cancellationReason = options.reason ?? options.note;
    }
  }

  // Atomic conditional update prevents concurrent conflicting transitions!
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status },
    {
      $set: updateSet,
      $push: {
        statusHistory: {
          status: targetStatus,
          at: now,
          actorId: actor.userId,
          actorRole: actor.role,
          note: options.note ?? options.reason,
        },
      },
    },
    { new: true },
  );

  if (!updated) {
    throw Errors.conflict(
      'CONCURRENT_STATE_CHANGE',
      'Order status was modified concurrently. Please retry after fetching latest state.',
    );
  }

  // Release rider capacity atomically when delivered or cancelled
  if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && updated.assignedRiderId) {
    await Rider.findOneAndUpdate(
      { _id: updated.assignedRiderId, activeOrderIds: updated._id },
      {
        $inc: {
          activeOrderCount: -1,
          ...(targetStatus === 'DELIVERED' ? { totalCompletedDeliveries: 1 } : {}),
        },
        $pull: { activeOrderIds: updated._id },
      },
    );
  }

  // Trigger lifecycle side effects asynchronously (dispatch queue / offer cleanup)
  if (targetStatus === 'READY' && onOrderReadyHook) {
    await onOrderReadyHook(updated._id.toString());
  }
  if (targetStatus === 'CANCELLED' && onOrderCancelledHook) {
    await onOrderCancelledHook(updated._id.toString(), options.reason ?? options.note);
  }

  // Emit live status update to SSE subscribers
  eventBus.emitOrderEvent(updated._id.toString(), 'order.status', {
    status: updated.status,
    previousStatus: order.status,
    assignedRiderId: updated.assignedRiderId ? updated.assignedRiderId.toString() : null,
    etaMinutes: updated.etaMinutes,
    estimatedDeliveryAt: updated.estimatedDeliveryAt,
    note: options.note ?? options.reason,
  });

  return updated;
}

/**
 * Authorize viewing an order (owner customer, owner restaurant, assigned rider, or admin).
 */
export function assertCanViewOrder(order: IOrder, user: AuthPayload): void {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customerId.toString() === user.userId) return;
  if (user.role === 'restaurant' && order.restaurantId.toString() === user.userId) return;
  if (user.role === 'rider' && order.assignedRiderId?.toString() === user.userId) return;
  throw Errors.forbidden('You do not have permission to view this order');
}
