import { EventEmitter } from 'node:events';

export type RealtimeEventType =
  | 'order.created'
  | 'order.payment'
  | 'order.status'
  | 'order.assigned'
  | 'order.offer'
  | 'order.location'
  | 'order.eta'
  | 'dispatch.surge'
  | 'rider.offline';

export interface RealtimeEvent {
  type: RealtimeEventType;
  orderId?: string;
  riderId?: string;
  timestamp: string;
  data: Record<string, unknown>;
}

class TomatoEventBus extends EventEmitter {
  emitOrderEvent(orderId: string, type: RealtimeEventType, data: Record<string, unknown>) {
    const event: RealtimeEvent = {
      type,
      orderId,
      timestamp: new Date().toISOString(),
      data,
    };
    this.emit(`order:${orderId}`, event);
    this.emit('global', event);
  }

  emitRiderEvent(riderId: string, type: RealtimeEventType, data: Record<string, unknown>) {
    const event: RealtimeEvent = {
      type,
      riderId,
      timestamp: new Date().toISOString(),
      data,
    };
    this.emit(`rider:${riderId}`, event);
    this.emit('global', event);
  }

  emitGlobal(type: RealtimeEventType, data: Record<string, unknown>) {
    const event: RealtimeEvent = {
      type,
      timestamp: new Date().toISOString(),
      data,
    };
    this.emit('global', event);
  }
}

export const eventBus = new TomatoEventBus();
// Allow many concurrent SSE subscribers (100+ simulated orders)
eventBus.setMaxListeners(2000);
