import mongoose, { Schema, type Document } from 'mongoose';

export interface IRider extends Document {
  _id: mongoose.Types.ObjectId;
  name: string;
  capacity: number;
  activeOrderCount: number;
  activeOrderIds: mongoose.Types.ObjectId[];
  isOnline: boolean;
  location?: {
    type: 'Point';
    coordinates: [number, number]; // [lng, lat]
  };
  heading?: number;
  speedKmh?: number;
  lastPingAt: Date | null;
  totalCompletedDeliveries: number;
  createdAt: Date;
  updatedAt: Date;
}

const riderSchema = new Schema<IRider>(
  {
    name: { type: String, required: true, trim: true },
    capacity: { type: Number, required: true, default: 2, min: 1, max: 10 },
    activeOrderCount: { type: Number, required: true, default: 0, min: 0 },
    activeOrderIds: { type: [Schema.Types.ObjectId], default: [], ref: 'Order' },
    isOnline: { type: Boolean, required: true, default: false, index: true },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: false },
    },
    heading: { type: Number, min: 0, max: 360 },
    speedKmh: { type: Number, min: 0, max: 150 },
    lastPingAt: { type: Date, default: null, index: true },
    totalCompletedDeliveries: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);

// Geospatial index for high-speed nearest-rider queries ($geoNear)
riderSchema.index({ location: '2dsphere' }, { sparse: true });
// Compound index for offline reaper & dispatch candidate scans
riderSchema.index({ isOnline: 1, activeOrderCount: 1, lastPingAt: 1 });

export const Rider = mongoose.model<IRider>('Rider', riderSchema);
