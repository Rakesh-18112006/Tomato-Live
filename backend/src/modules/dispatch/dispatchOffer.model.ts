import mongoose, { Schema, type Document } from 'mongoose';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED';

export interface IDispatchOffer extends Document {
  _id: mongoose.Types.ObjectId;
  orderId: mongoose.Types.ObjectId;
  riderId: mongoose.Types.ObjectId;
  status: OfferStatus;
  attempt: number;
  distanceKm: number;
  surgeMultiplier: number;
  isBatched: boolean;
  batchId: string | null;
  expiresAt: Date;
  respondedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const dispatchOfferSchema = new Schema<IDispatchOffer>(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    riderId: { type: Schema.Types.ObjectId, ref: 'Rider', required: true, index: true },
    status: {
      type: String,
      enum: ['PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED'],
      required: true,
      default: 'PENDING',
      index: true,
    },
    attempt: { type: Number, required: true, default: 1 },
    distanceKm: { type: Number, required: true, default: 0 },
    surgeMultiplier: { type: Number, required: true, default: 1 },
    isBatched: { type: Boolean, default: false },
    batchId: { type: String, default: null },
    expiresAt: { type: Date, required: true, index: true },
    respondedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// DB-level invariant: an order can have AT MOST ONE PENDING offer at any instant!
dispatchOfferSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'PENDING' },
    name: 'uniq_pending_offer_per_order',
  },
);

// Fast lookup for GET /api/riders/:id/offers
dispatchOfferSchema.index({ riderId: 1, status: 1, expiresAt: 1 });
// Fast lookup for timeout sweeper
dispatchOfferSchema.index({ status: 1, expiresAt: 1 });

export const DispatchOffer = mongoose.model<IDispatchOffer>('DispatchOffer', dispatchOfferSchema);
