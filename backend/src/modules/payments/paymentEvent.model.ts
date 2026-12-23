import mongoose, { Schema, type Document } from 'mongoose';

export interface IPaymentEvent extends Document {
  eventId: string;
  type: string;
  orderId: string;
  amount: number;
  signatureTimestamp: number;
  payloadHash: string;
  outcome: 'processed' | 'ignored' | 'rejected';
  processedAt: Date;
}

const paymentEventSchema = new Schema<IPaymentEvent>(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    type: { type: String, required: true },
    orderId: { type: String, required: true, index: true },
    amount: { type: Number, required: true },
    signatureTimestamp: { type: Number, required: true },
    payloadHash: { type: String, required: true },
    outcome: {
      type: String,
      enum: ['processed', 'ignored', 'rejected'],
      required: true,
      default: 'processed',
    },
    processedAt: { type: Date, required: true, default: Date.now },
  },
  { timestamps: true },
);

export const PaymentEvent = mongoose.model<IPaymentEvent>('PaymentEvent', paymentEventSchema);
