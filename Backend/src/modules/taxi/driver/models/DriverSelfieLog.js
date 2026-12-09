import mongoose from 'mongoose';

// One row per verification selfie, kept so admins can review a driver's history.
const driverSelfieLogSchema = new mongoose.Schema(
  {
    driverId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiDriver',
      required: true,
      index: true,
    },
    imageUrl: {
      type: String,
      required: true,
      trim: true,
    },
    capturedAt: {
      type: Date,
      required: true,
    },
    location: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        default: undefined,
      },
    },
    source: {
      type: String,
      default: 'go_online',
      trim: true,
    },
  },
  {
    timestamps: true,
  },
);

driverSelfieLogSchema.index({ driverId: 1, capturedAt: -1 });

export const DriverSelfieLog =
  mongoose.models.TaxiDriverSelfieLog ||
  mongoose.model('TaxiDriverSelfieLog', driverSelfieLogSchema);
