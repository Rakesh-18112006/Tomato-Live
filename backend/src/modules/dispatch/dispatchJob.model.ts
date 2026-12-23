import mongoose, { Schema, type Document } from 'mongoose';

export type DispatchJobType = 'DISPATCH_ORDER' | 'CHECK_OFFER_TIMEOUT';
export type DispatchJobStatus = 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';

export interface IDispatchJob extends Document {
  _id: mongoose.Types.ObjectId;
  type: DispatchJobType;
  orderId: mongoose.Types.ObjectId;
  offerId?: mongoose.Types.ObjectId;
  status: DispatchJobStatus;
  runAt: Date;
  lockedUntil: Date | null;
  lockedBy: string | null;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const dispatchJobSchema = new Schema<IDispatchJob>(
  {
    type: {
      type: String,
      enum: ['DISPATCH_ORDER', 'CHECK_OFFER_TIMEOUT'],
      required: true,
      index: true,
    },
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    offerId: { type: Schema.Types.ObjectId, ref: 'DispatchOffer', default: null },
    status: {
      type: String,
      enum: ['QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED'],
      required: true,
      default: 'QUEUED',
      index: true,
    },
    runAt: { type: Date, required: true, default: Date.now, index: true },
    lockedUntil: { type: Date, default: null },
    lockedBy: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 12 },
    lastError: { type: String, default: null },
  },
  { timestamps: true },
);

// Fast polling index for the async dispatch worker
dispatchJobSchema.index({ status: 1, runAt: 1 });
dispatchJobSchema.index({ status: 1, lockedUntil: 1 });

export const DispatchJob = mongoose.model<IDispatchJob>('DispatchJob', dispatchJobSchema);
