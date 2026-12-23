import mongoose, { Schema, type Document } from 'mongoose';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED';

export interface IOrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface IStatusHistoryEntry {
  status: OrderStatus;
  at: Date;
  actorId?: string;
  actorRole?: string;
  note?: string;
}

export interface IOrder extends Document {
  _id: mongoose.Types.ObjectId;
  customerId: mongoose.Types.ObjectId;
  restaurantId: mongoose.Types.ObjectId;
  assignedRiderId: mongoose.Types.ObjectId | null;
  activeOfferId: mongoose.Types.ObjectId | null;
  batchId: string | null;

  status: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentId: string | null;
  paidAt: Date | null;

  items: IOrderItem[];
  subtotal: number;
  deliveryFee: number;
  surgeMultiplier: number;
  total: number;

  pickupLocation: {
    type: 'Point';
    coordinates: [number, number]; // [lng, lat]
  };
  dropoffLocation: {
    type: 'Point';
    coordinates: [number, number]; // [lng, lat]
  };

  idempotencyKey: string;
  requestHash: string;

  etaMinutes: number | null;
  estimatedDeliveryAt: Date | null;
  promisedPrepMinutes: number;
  dispatchAttempts: number;
  lastDispatchError: string | null;

  statusHistory: IStatusHistoryEntry[];
  placedAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  assignedAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  cancellationReason: string | null;

  createdAt: Date;
  updatedAt: Date;
}

const orderItemSchema = new Schema<IOrderItem>(
  {
    name: { type: String, required: true, trim: true },
    quantity: { type: Number, required: true, min: 1 },
    price: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const statusHistorySchema = new Schema<IStatusHistoryEntry>(
  {
    status: {
      type: String,
      enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
      required: true,
    },
    at: { type: Date, required: true, default: Date.now },
    actorId: { type: String },
    actorRole: { type: String },
    note: { type: String },
  },
  { _id: false },
);

const orderSchema = new Schema<IOrder>(
  {
    customerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    restaurantId: { type: Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    assignedRiderId: { type: Schema.Types.ObjectId, ref: 'Rider', default: null, index: true },
    activeOfferId: { type: Schema.Types.ObjectId, ref: 'DispatchOffer', default: null },
    batchId: { type: String, default: null, index: true },

    status: {
      type: String,
      enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
      required: true,
      default: 'PLACED',
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'],
      required: true,
      default: 'PENDING',
      index: true,
    },
    paymentId: { type: String, default: null },
    paidAt: { type: Date, default: null },

    items: { type: [orderItemSchema], default: [] },
    subtotal: { type: Number, required: true, min: 0 },
    deliveryFee: { type: Number, required: true, default: 0, min: 0 },
    surgeMultiplier: { type: Number, required: true, default: 1, min: 1 },
    total: { type: Number, required: true, min: 0 },

    pickupLocation: {
      type: { type: String, enum: ['Point'], required: true, default: 'Point' },
      coordinates: { type: [Number], required: true },
    },
    dropoffLocation: {
      type: { type: String, enum: ['Point'], required: true, default: 'Point' },
      coordinates: { type: [Number], required: true },
    },

    idempotencyKey: { type: String, required: true },
    requestHash: { type: String, required: true },

    etaMinutes: { type: Number, default: null },
    estimatedDeliveryAt: { type: Date, default: null },
    promisedPrepMinutes: { type: Number, default: 15 },
    dispatchAttempts: { type: Number, default: 0 },
    lastDispatchError: { type: String, default: null },

    statusHistory: { type: [statusHistorySchema], default: [] },
    placedAt: { type: Date, required: true, default: Date.now },
    acceptedAt: { type: Date, default: null },
    readyAt: { type: Date, default: null },
    assignedAt: { type: Date, default: null },
    pickedUpAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancellationReason: { type: String, default: null },
  },
  { timestamps: true },
);

// Strictly enforce idempotent order creation per customer at the database level
orderSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true });
// Useful composite indexes for dispatch & ops queries
orderSchema.index({ status: 1, assignedRiderId: 1, readyAt: 1 });
orderSchema.index({ pickupLocation: '2dsphere' });
orderSchema.index({ dropoffLocation: '2dsphere' });

export const Order = mongoose.model<IOrder>('Order', orderSchema);
