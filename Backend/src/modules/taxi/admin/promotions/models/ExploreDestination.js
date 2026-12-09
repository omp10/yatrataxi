import mongoose from 'mongoose';

const exploreDestinationSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    label: {
      type: String,
      required: true,
      trim: true,
    },
    code: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    dropLocation: {
      type: String,
      required: true,
      trim: true,
    },
    image: {
      type: String,
      required: true,
      trim: true,
    },
    imagePublicId: {
      type: String,
      default: '',
      trim: true,
    },
    description: {
      type: String,
      default: '',
      trim: true,
    },
    category: {
      type: String,
      default: 'spiritual',
      trim: true,
      index: true,
    },
    // Lowest of the per-vehicle fares, shown as the "from" price.
    baseFare: {
      type: Number,
      default: 0,
    },
    // { [vehicleTypeId]: fare }; a vehicle without a positive fare is not offered.
    vehicleFares: {
      type: mongoose.Schema.Types.Mixed,
      default: () => ({}),
    },
    distance: {
      type: String,
      default: '',
      trim: true,
    },
    emoji: {
      type: String,
      default: '🛕',
      trim: true,
    },
    order: {
      type: Number,
      default: 0,
      index: true,
    },
    active: {
      type: Boolean,
      default: true,
      index: true,
    },
    isFeatured: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true },
);

exploreDestinationSchema.index({ active: 1, category: 1, order: 1, createdAt: -1 });

export const ExploreDestination =
  mongoose.models.TaxiExploreDestination ||
  mongoose.model('TaxiExploreDestination', exploreDestinationSchema);
