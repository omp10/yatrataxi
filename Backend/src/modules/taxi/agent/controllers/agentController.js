import crypto from 'node:crypto';
import mongoose from 'mongoose';
import QRCode from 'qrcode';
import { env } from '../../../../config/env.js';
import { ApiError } from '../../../../utils/ApiError.js';
import { AdminBusinessSetting } from '../../admin/models/AdminBusinessSetting.js';
import { hashPassword } from '../../services/passwordService.js';
import { signAccessToken } from '../../services/tokenService.js';
import { normalizePoint } from '../../../../utils/geo.js';
import { Agent } from '../models/Agent.js';
import { AgentWallet } from '../models/AgentWallet.js';
import { AgentLoginSession } from '../models/AgentLoginSession.js';
import { AgentNeededDocument } from '../../admin/models/AgentNeededDocument.js';
import { AgentWithdrawalRequest } from '../models/AgentWithdrawalRequest.js';
import { DEFAULT_AGENT_REFERRAL_SETTINGS } from '../../admin/services/adminService.js';
import { BusService } from '../../admin/models/BusService.js';
import { BusSeatHold } from '../../user/models/BusSeatHold.js';
import { BusBooking } from '../../user/models/BusBooking.js';
import { PoolingBooking } from '../../admin/models/PoolingBooking.js';
import { EntertainmentBooking } from '../../entertainment/models/EntertainmentBooking.js';
import { PoolingRoute } from '../../admin/models/PoolingRoute.js';
import { Airport } from '../../admin/models/Airport.js';
import { User } from '../../user/models/User.js';
import { Ride } from '../../user/models/Ride.js';
import { getRideDetails, createRideRecord } from '../../services/rideService.js';
import { persistPoolingBooking, resolvePoolingBookingInput } from '../../user/controllers/poolingController.js';
import { startDispatchFlow } from '../../services/dispatchService.js';
import { listAgentWalletTransactions, serializeAgentWallet, ensureAgentWallet, withMongoSession } from '../services/agentWalletService.js';
import { creditAgentCommission, getDefaultAgentCommissionConfig, computeAgentCommissionAmount, syncPendingSubAgentReferralRewards } from '../services/agentCommissionService.js';
import { startAgentLoginOtp, verifyAgentLoginOtp } from '../services/agentLoginOtpService.js';
import { assignPushTokenToEntity } from '../../services/pushTokenService.js';

const toCleanString = (value) => String(value || '').trim();
const normalizePhone = (value) => {
  const digits = toCleanString(value).replace(/\D/g, '');
  return digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
};
const normalizeEmail = (value) => toCleanString(value).toLowerCase();
const normalizeReferralCode = (value) => toCleanString(value).toUpperCase();
const roundMoney = (value) => Math.round(Number(value || 0) * 100) / 100;
const slugify = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'document';

const createAgentSessionPayload = (agent) => ({
  token: signAccessToken({ sub: String(agent._id), role: 'agent' }),
  agent: {
    id: String(agent._id),
    name: agent.name || '',
    phone: agent.phone || '',
    email: agent.email || '',
    referralCode: agent.referralCode || '',
    active: agent.active !== false,
    status: agent.status || 'active',
    commissionConfig: agent.commissionConfig || {},
    metrics: agent.metrics || {},
    payout: agent.payout || {},
    deletionRequest: {
      status: agent.deletionRequest?.status || 'none',
      requestedAt: agent.deletionRequest?.requestedAt || null,
      adminNote: agent.deletionRequest?.adminNote || '',
    },
  },
});

const ensureActiveAgent = (agent) => {
  if (!agent || agent.active === false || String(agent.status || '').toLowerCase() !== 'active') {
    throw new ApiError(403, 'Agent account is inactive');
  }
};

const generateUserReferralCode = (user) => {
  const idPart = String(user?._id || '').slice(-6).toUpperCase();
  const phonePart = String(user?.phone || '').slice(-4);
  return `USR${phonePart}${idPart}`.replace(/\W/g, '');
};

const normalizeOriginCandidate = (value = '') => {
  const trimmed = toCleanString(value).replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
};

const isPublicWebOrigin = (value = '') => {
  const origin = normalizeOriginCandidate(value);
  if (!origin) return false;
  try {
    const { protocol, hostname } = new URL(origin);
    if (!['http:', 'https:'].includes(protocol)) return false;
    return !['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(hostname);
  } catch {
    return false;
  }
};

const getFrontendBaseUrl = (req) => {
  const configuredOrigins = [
    env.phonePeRedirectBaseUrl,
    env.publicFrontendUrl,
    ...String(env.corsOrigin || '')
      .split(',')
      .map((value) => value.trim()),
  ]
    .map(normalizeOriginCandidate)
    .filter(Boolean);

  const requestCandidates = [
    normalizeOriginCandidate(req?.get?.('origin')),
    normalizeOriginCandidate(req?.get?.('referer')),
    (() => {
      const forwardedProto = String(req?.get?.('x-forwarded-proto') || '').trim();
      const forwardedHost = String(req?.get?.('x-forwarded-host') || '').trim();
      if (!forwardedProto || !forwardedHost) return '';
      return normalizeOriginCandidate(`${forwardedProto}://${forwardedHost}`);
    })(),
    (() => {
      const host = String(req?.get?.('host') || '').trim();
      const proto =
        String(req?.protocol || '').trim() ||
        String(req?.get?.('x-forwarded-proto') || '').trim() ||
        'http';
      if (!host) return '';
      return normalizeOriginCandidate(`${proto}://${host}`);
    })(),
  ].filter(Boolean);

  const preferredPublicOrigin =
    configuredOrigins.find(isPublicWebOrigin) ||
    requestCandidates.find(isPublicWebOrigin);

  if (preferredPublicOrigin) {
    return preferredPublicOrigin;
  }

  return (
    requestCandidates[0] ||
    configuredOrigins[0] ||
    'http://localhost:5173'
  );
};

const buildAgentReferralLink = (req, referralCode) => {
  const origin = getFrontendBaseUrl(req);
  return `${origin}/taxi/user/signup?ref=${encodeURIComponent(referralCode)}`;
};

const buildAgentAgentReferralLink = (req, referralCode) => {
  const origin = getFrontendBaseUrl(req);
  return `${origin}/taxi/agent/login?ref=${encodeURIComponent(referralCode)}`;
};

const serializeCustomer = (user = {}) => ({
  id: String(user._id || ''),
  name: user.name || '',
  phone: user.phone || '',
  email: user.email || '',
  referredByAgent: user.referredByAgent ? String(user.referredByAgent) : '',
  referralCode: user.referralCode || '',
});

export const resolveOrCreateCustomer = async ({ agent, customer = {}, session = null }) => {
  const phone = normalizePhone(customer.phone);
  const name = toCleanString(customer.name) || 'Walk-in Customer';
  const email = normalizeEmail(customer.email);

  if (!/^\d{10}$/.test(phone)) {
    throw new ApiError(400, 'Customer phone must be a valid 10-digit number');
  }

  let user = await User.findOne({ phone }).session(session);
  if (user) {
    if (!user.referredByAgent) {
      user.referredByAgent = agent._id;
      await user.save({ session });
      await Agent.updateOne({ _id: agent._id }, { $inc: { 'metrics.totalCustomers': 1 } }, { session });
    }
    return user;
  }

  user = await User.create(
    [{
      phone,
      name,
      email,
      countryCode: '+91',
      password: await hashPassword(crypto.randomBytes(18).toString('hex')),
      isVerified: true,
      active: true,
      isActive: true,
      referredByAgent: agent._id,
    }],
    { session },
  );

  const createdUser = user[0];
  createdUser.referralCode = generateUserReferralCode(createdUser);
  await createdUser.save({ session });
  await Agent.updateOne({ _id: agent._id }, { $inc: { 'metrics.totalCustomers': 1 } }, { session });
  return createdUser;
};

const createAnonymousWalkInCustomer = async ({ agent, session = null }) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const generatedPhone = `8${String(Date.now()).slice(-5)}${String(Math.floor(1000 + Math.random() * 9000)).slice(-4)}`;
    const existing = await User.findOne({ phone: generatedPhone }).session(session);
    if (existing) {
      continue;
    }

    const created = await User.create(
      [{
        phone: generatedPhone,
        name: 'Walk-in Customer',
        email: '',
        countryCode: '+91',
        password: await hashPassword(crypto.randomBytes(18).toString('hex')),
        isVerified: true,
        active: true,
        isActive: true,
        referredByAgent: agent._id,
      }],
      { session },
    );

    const customer = created[0];
    customer.referralCode = generateUserReferralCode(customer);
    await customer.save({ session });
    await Agent.updateOne({ _id: agent._id }, { $inc: { 'metrics.totalCustomers': 1 } }, { session });
    return customer;
  }

  throw new ApiError(500, 'Unable to create walk-in customer for seat reservation');
};

const serializeAgentRideBooking = (ride = {}) => {
  const isCancelled = String(ride.status || '').toLowerCase() === 'cancelled';
  const commissionReversed = Boolean(ride.agentMeta?.commissionReversed || isCancelled);
  const commissionAmount = commissionReversed ? 0 : Number(ride.agentMeta?.commissionAmount || 0);

  return {
    id: String(ride._id || ''),
    kind: 'ride',
    serviceType: ride.serviceType || 'ride',
    status: ride.status || '',
    liveStatus: ride.liveStatus || '',
    fare: Number(ride.fare || 0),
    amount: Number(ride.fare || 0),
    paymentMethod: ride.paymentMethod || '',
    pickupAddress: ride.pickupAddress || '',
    dropAddress: ride.dropAddress || '',
    customerName: ride.agentMeta?.customerName || '',
    customerPhone: ride.agentMeta?.customerPhone || '',
    commissionAmount,
    originalCommissionAmount: Number(ride.agentMeta?.commissionAmount || 0),
    commissionReversed,
    commissionMode: ride.agentMeta?.commissionMode || '',
    commissionCreditedAt: ride.agentMeta?.commissionCreditedAt || null,
    createdAt: ride.createdAt || null,
  };
};

const serializeAgentBusBooking = (booking = {}) => {
  const isCancelled = String(booking.status || '').toLowerCase() === 'cancelled';
  const commissionReversed = Boolean(booking.agentMeta?.commissionReversed || isCancelled);
  const commissionAmount = commissionReversed ? 0 : Number(booking.agentMeta?.commissionAmount || 0);

  return {
    id: String(booking._id || ''),
    kind: 'bus',
    bookingCode: booking.bookingCode || '',
    status: booking.status || '',
    travelDate: booking.travelDate || '',
    amount: Number(booking.amount || 0),
    seatLabels: Array.isArray(booking.seatLabels) ? booking.seatLabels : [],
    customerName: booking.agentMeta?.customerName || booking.passenger?.name || '',
    customerPhone: booking.agentMeta?.customerPhone || booking.passenger?.phone || '',
    route: {
      fromCity: booking.routeSnapshot?.originCity || '',
      toCity: booking.routeSnapshot?.destinationCity || '',
      busName: booking.routeSnapshot?.busName || '',
      operatorName: booking.routeSnapshot?.operatorName || '',
    },
    commissionAmount,
    originalCommissionAmount: Number(booking.agentMeta?.commissionAmount || 0),
    commissionReversed,
    commissionMode: booking.agentMeta?.commissionMode || '',
    commissionCreditedAt: booking.agentMeta?.commissionCreditedAt || null,
    createdAt: booking.createdAt || null,
  };
};

const serializeAgentPoolingBooking = (booking = {}) => {
  const isCancelled = String(booking.bookingStatus || '').toLowerCase() === 'cancelled';
  const commissionReversed = Boolean(booking.agentMeta?.commissionReversed || isCancelled);
  const commissionAmount = commissionReversed ? 0 : Number(booking.agentMeta?.commissionAmount || 0);

  return {
    id: String(booking._id || ''),
    kind: 'pooling',
    bookingCode: booking.bookingId || '',
    status: booking.bookingStatus || '',
    travelDate: booking.travelDate || '',
    amount: Number(booking.fare || 0),
    seatLabels: Array.isArray(booking.selectedSeats) ? booking.selectedSeats : [],
    customerName: booking.agentMeta?.customerName || booking.user?.name || '',
    customerPhone: booking.agentMeta?.customerPhone || booking.user?.phone || '',
    route: {
      fromCity: booking.pickupLabel || booking.route?.originLabel || '',
      toCity: booking.dropLabel || booking.route?.destinationLabel || '',
      busName: booking.route?.routeName || '',
      operatorName: '',
    },
    commissionAmount,
    originalCommissionAmount: Number(booking.agentMeta?.commissionAmount || 0),
    commissionReversed,
    commissionMode: booking.agentMeta?.commissionMode || '',
    commissionCreditedAt: booking.agentMeta?.commissionCreditedAt || null,
    createdAt: booking.createdAt || null,
  };
};

const flattenBusBlueprintSeats = (blueprint = {}) =>
  ['lowerDeck', 'upperDeck']
    .flatMap((deckKey) => Array.isArray(blueprint?.[deckKey]) ? blueprint[deckKey] : [])
    .flatMap((row) => (Array.isArray(row) ? row : []))
    .filter((cell) => cell?.kind === 'seat' && cell?.id);

const findBusSchedule = (busService, scheduleId) =>
  (Array.isArray(busService?.schedules) ? busService.schedules : []).find(
    (item) => String(item?.id || '') === String(scheduleId || ''),
  );

const getBusServicePickupAndDropStops = (busService = {}, schedule = {}) => {
  const allStops = Array.isArray(busService.route?.stops) ? busService.route.stops : [];
  const originCity = busService.route?.originCity || '';
  const destinationCity = busService.route?.destinationCity || '';

  const pickupStops = [];
  const dropStops = [];

  if (allStops.length > 0) {
    allStops.forEach((s, idx) => {
      const stopObj = {
        id: String(s.id || `stop-${idx}`),
        stopIndex: Number(s.stopIndex || idx),
        city: String(s.city || '').trim(),
        pointName: String(s.pointName || '').trim() || `${String(s.city || '').trim()} Stop`,
        stopType: s.stopType || 'both',
        time: s.departureTime || s.arrivalTime || (s.stopType === 'drop' ? schedule?.arrivalTime : schedule?.departureTime) || '',
        departureTime: s.departureTime || '',
        arrivalTime: s.arrivalTime || '',
      };
      if (['pickup', 'both'].includes(stopObj.stopType)) {
        pickupStops.push(stopObj);
      }
      if (['drop', 'both'].includes(stopObj.stopType)) {
        dropStops.push(stopObj);
      }
    });
  }

  if (!pickupStops.some((p) => p.city.toLowerCase() === originCity.toLowerCase())) {
    pickupStops.unshift({
      id: 'pickup-origin',
      stopIndex: 0,
      city: originCity,
      pointName: originCity ? `${originCity} Main Boarding Point` : 'Main Boarding Point',
      stopType: 'pickup',
      time: schedule?.departureTime || '',
      departureTime: schedule?.departureTime || '',
      arrivalTime: '',
    });
  }

  if (!dropStops.some((d) => d.city.toLowerCase() === destinationCity.toLowerCase())) {
    dropStops.push({
      id: 'drop-destination',
      stopIndex: allStops.length || 1,
      city: destinationCity,
      pointName: destinationCity ? `${destinationCity} Main Dropping Point` : 'Main Dropping Point',
      stopType: 'drop',
      time: schedule?.arrivalTime || '',
      departureTime: '',
      arrivalTime: schedule?.arrivalTime || '',
    });
  }

  return { pickupStops, dropStops, allStops };
};

const normalizeBusTravelDate = (value) => {
  const raw = toCleanString(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return raw;
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new ApiError(400, 'travelDate must be in YYYY-MM-DD format');
  }

  return parsed.toISOString().slice(0, 10);
};

const searchBusSeatAvailability = async ({ busService, scheduleId, travelDate }) => {
  const heldSeats = await BusSeatHold.find({
    busServiceId: busService._id,
    scheduleId,
    travelDate,
    status: { $in: ['held', 'booked'] },
  })
    .select('seatId')
    .lean();

  const blockedIds = new Set(heldSeats.map((item) => String(item.seatId || '')));
  return flattenBusBlueprintSeats(busService.blueprint || {}).map((seat) => ({
    id: String(seat.id || ''),
    label: seat.label || seat.id || '',
    variant: seat.variant || 'seat',
    status: blockedIds.has(String(seat.id || '')) ? 'booked' : 'available',
  }));
};

const resolveBusSeatPrice = (busService = {}, seat = {}) => {
  const variantPricing = busService?.variantPricing || {};
  const defaultPrice = Number(busService?.seatPrice || 0);
  const variantKey = String(seat?.variant || 'seat').trim().toLowerCase();
  const resolvedPrice = variantPricing?.[variantKey] ?? variantPricing?.seat ?? defaultPrice;
  return Number.isFinite(Number(resolvedPrice)) ? Number(resolvedPrice) : defaultPrice;
};

const createPoolingBookingCode = () =>
  `POOL${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

const createBusBookingCode = () =>
  `BAG${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

export const sendAgentLoginOtp = async (req, res) => {
  const result = await startAgentLoginOtp({
    phone: req.body?.phone,
  });

  res.json({
    success: true,
    message: result.message,
    data: result,
  });
};

export const loginAgent = async (req, res) => {
  const result = await verifyAgentLoginOtp({
    phone: req.body?.phone,
    otp: req.body?.otp,
  });

  res.json({
    success: true,
    message: result.message,
    data: result,
  });
};

const buildAgentDocumentFields = (item = {}) => {
  const baseKey = `${slugify(item.name)}_${String(item._id || '').replace(/[^a-zA-Z0-9]/g, '')}`;
  if (String(item.image_type || 'front_back') === 'front_back') {
    return [
      { key: `${baseKey}_front`, label: `${item.name} Front`, side: 'front', required: item.is_required !== false },
      { key: `${baseKey}_back`, label: `${item.name} Back`, side: 'back', required: item.is_required !== false },
    ];
  }

  return [
    {
      key: baseKey,
      label: String(item.image_type || '') === 'back' ? `${item.name} Back` : String(item.image_type || '') === 'front' ? `${item.name} Front` : item.name,
      side: String(item.image_type || '') === 'back' ? 'back' : String(item.image_type || '') === 'front' ? 'front' : 'single',
      required: item.is_required !== false,
    },
  ];
};

export const getAgentOnboardingDocuments = async (_req, res) => {
  const items = await AgentNeededDocument.find({ active: true }).sort({ createdAt: -1 }).lean();
  res.json({
    success: true,
    data: {
      results: items.map((item) => ({
        id: String(item._id),
        name: item.name || '',
        image_type: item.image_type || 'front_back',
        is_required: item.is_required !== false,
        has_expiry_date: Boolean(item.has_expiry_date),
        has_identify_number: Boolean(item.has_identify_number),
        fields: buildAgentDocumentFields(item),
      })),
    },
  });
};

export const completeAgentOnboarding = async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const name = toCleanString(req.body?.name);
  const email = normalizeEmail(req.body?.email);
  const notes = toCleanString(req.body?.notes);
  const rawDocuments = req.body?.documents && typeof req.body.documents === 'object' ? req.body.documents : {};
  const rawDocumentMeta = req.body?.documentMeta && typeof req.body.documentMeta === 'object' ? req.body.documentMeta : {};

  if (!/^\d{10}$/.test(phone)) {
    throw new ApiError(400, 'A valid 10-digit phone number is required');
  }
  if (!name) {
    throw new ApiError(400, 'Agent name is required');
  }

  const session = await AgentLoginSession.findOne({ phone });
  if (!session || session.flow !== 'new' || !session.verifiedAt) {
    throw new ApiError(403, 'Verify OTP before completing onboarding');
  }

  const configuredDocs = await AgentNeededDocument.find({ active: true }).lean();
  const requiredFields = configuredDocs.flatMap((item) => buildAgentDocumentFields(item).filter((field) => field.required));
  const missingField = requiredFields.find((field) => !toCleanString(rawDocuments?.[field.key]?.imageUrl || rawDocuments?.[field.key]?.secureUrl || rawDocuments?.[field.key]?.url));
  if (missingField) {
    throw new ApiError(400, `Please upload ${missingField.label}`);
  }

  const missingMetaRequirement = configuredDocs.find((item) => {
    const templateMeta = rawDocumentMeta[String(item._id)] || {};
    if (item.has_identify_number && !toCleanString(templateMeta.documentNumber)) {
      return true;
    }
    if (item.has_expiry_date && !toCleanString(templateMeta.expiryDate)) {
      return true;
    }
    return false;
  });

  if (missingMetaRequirement) {
    if (missingMetaRequirement.has_identify_number) {
      throw new ApiError(400, `Please enter the ID number for ${missingMetaRequirement.name}`);
    }
    throw new ApiError(400, `Please enter the expiry date for ${missingMetaRequirement.name}`);
  }

  const documentConfigMap = new Map(configuredDocs.map((item) => [String(item._id), item]));
  const fieldConfigMap = new Map(
    configuredDocs.flatMap((item) =>
      buildAgentDocumentFields(item).map((field) => [field.key, { field, config: item }]),
    ),
  );

  const documents = Object.fromEntries(
    Object.entries(rawDocuments).map(([key, value]) => [
      key,
      (() => {
        const fieldConfig = fieldConfigMap.get(key);
        const configId = String(fieldConfig?.config?._id || '');
        const templateMeta = rawDocumentMeta[configId] || {};
        return {
          label: toCleanString(value?.label) || key,
          side: toCleanString(value?.side) || 'single',
          imageUrl: toCleanString(value?.imageUrl || value?.secureUrl || value?.url),
          uploadedAt: value?.uploadedAt ? new Date(value.uploadedAt) : new Date(),
          documentNumber: documentConfigMap.get(configId)?.has_identify_number ? toCleanString(templateMeta.documentNumber) : '',
          expiryDate:
            documentConfigMap.get(configId)?.has_expiry_date && toCleanString(templateMeta.expiryDate)
              ? new Date(templateMeta.expiryDate)
              : null,
        };
      })(),
    ]),
  );

  const existingAgent = await Agent.findOne({ phone });
  if (existingAgent) {
    throw new ApiError(409, 'Agent account already exists for this number');
  }

  const incomingReferralCode = normalizeReferralCode(req.body?.referralCode);
  let referrerAgent = null;
  if (incomingReferralCode) {
    referrerAgent = await Agent.findOne({ referralCode: incomingReferralCode });
  }

  const generatedPassword = await hashPassword(crypto.randomBytes(18).toString('hex'));
  const agent = await Agent.create({
    phone,
    name,
    email,
    password: generatedPassword,
    active: false,
    status: 'inactive',
    kycStatus: 'pending',
    referredByAgent: referrerAgent?._id || null,
    referralRewardPaid: false,
    commissionConfig: await getDefaultAgentCommissionConfig(),
    documents,
    notes,
    onboarding: {
      submittedAt: new Date(),
      reviewedAt: null,
      reviewNote: '',
    },
  });

  agent.referralCode = `AGT${String(agent.phone || '').slice(-4)}${String(agent._id).slice(-6).toUpperCase()}`.replace(/\W/g, '');
  await agent.save();

  if (referrerAgent?._id) {
    await Agent.updateOne(
      { _id: referrerAgent._id },
      { $inc: { 'metrics.referredAgentsCount': 1 } }
    );
  }
  await session.deleteOne();

  res.status(201).json({
    success: true,
    data: {
      nextStep: 'pending_review',
      agent: {
        id: String(agent._id),
        name: agent.name || '',
        phone: agent.phone || '',
        email: agent.email || '',
        kycStatus: agent.kycStatus || 'pending',
        status: agent.status || 'inactive',
        active: false,
        onboarding: agent.onboarding || {},
      },
    },
  });
};

export const getAgentProfile = async (req, res) => {
  const agent = await Agent.findById(req.auth.sub).lean();
  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  res.json({
    success: true,
    data: {
      ...createAgentSessionPayload(agent).agent,
      referralLink: buildAgentReferralLink(req, agent.referralCode || ''),
    },
  });
};

export const updateAgentProfile = async (req, res) => {
  const update = {
    name: toCleanString(req.body?.name),
    email: normalizeEmail(req.body?.email),
    notes: toCleanString(req.body?.notes),
    payout: {
      bankName: toCleanString(req.body?.payout?.bankName),
      accountHolder: toCleanString(req.body?.payout?.accountHolder),
      accountNumber: toCleanString(req.body?.payout?.accountNumber),
      ifscCode: toCleanString(req.body?.payout?.ifscCode),
      upiId: toCleanString(req.body?.payout?.upiId),
    },
  };

  const agent = await Agent.findByIdAndUpdate(
    req.auth.sub,
    { $set: update },
    { new: true, runValidators: true },
  );

  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  res.json({
    success: true,
    data: createAgentSessionPayload(agent).agent,
  });
};

export const requestAgentAccountDeletion = async (req, res) => {
  const reason = toCleanString(req.body?.reason);
  if (!reason) {
    throw new ApiError(400, 'Deletion reason is required');
  }

  const agent = await Agent.findById(req.auth.sub);
  if (!agent || agent.deletedAt) {
    throw new ApiError(404, 'Agent not found');
  }

  if (agent.deletionRequest?.status === 'pending') {
    res.json({
      success: true,
      data: {
        deletionRequestStatus: 'pending',
        requestedAt: agent.deletionRequest.requestedAt || null,
      },
      message: 'Deletion request is already pending admin review',
    });
    return;
  }

  agent.deletionRequest = {
    status: 'pending',
    reason: reason.slice(0, 300),
    requestedAt: new Date(),
    reviewedAt: null,
    reviewedBy: null,
    adminNote: '',
  };
  await agent.save();

  res.status(201).json({
    success: true,
    data: {
      deletionRequestStatus: agent.deletionRequest.status,
      requestedAt: agent.deletionRequest.requestedAt,
    },
  });
};

export const getAgentWallet = async (req, res) => {
  await syncPendingSubAgentReferralRewards(req.auth.sub);
  const wallet = await listAgentWalletTransactions(req.auth.sub);
  res.json({
    success: true,
    data: wallet,
  });
};

const serializeAgentWithdrawal = (item = {}) => ({
  id: String(item._id || ''),
  amount: roundMoney(item.amount || 0),
  status: item.status || 'pending',
  paymentMethod: item.payment_method || '',
  notes: item.notes || '',
  adminNote: item.adminNote || '',
  payoutSnapshot: item.payoutSnapshot || {},
  reviewedAt: item.reviewedAt || null,
  createdAt: item.createdAt || null,
});

export const listAgentWithdrawalRequests = async (req, res) => {
  const items = await AgentWithdrawalRequest.find({ agentId: req.auth.sub })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  res.json({ success: true, data: { results: items.map(serializeAgentWithdrawal) } });
};

export const createAgentWithdrawalRequest = async (req, res) => {
  const amount = roundMoney(req.body?.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, 'Withdrawal amount must be greater than zero');
  }

  const agent = await Agent.findById(req.auth.sub).lean();
  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  const payout = agent.payout || {};
  if (!toCleanString(payout.upiId) && !(toCleanString(payout.accountNumber) && toCleanString(payout.ifscCode))) {
    throw new ApiError(400, 'Add your bank account or UPI ID in profile before requesting a withdrawal');
  }

  const pending = await AgentWithdrawalRequest.findOne({ agentId: agent._id, status: 'pending' }).lean();
  if (pending) {
    throw new ApiError(409, 'You already have a pending withdrawal request');
  }

  const wallet = await listAgentWalletTransactions(agent._id);
  if (amount > wallet.balance) {
    throw new ApiError(400, 'Withdrawal amount exceeds your wallet balance');
  }

  const request = await AgentWithdrawalRequest.create({
    agentId: agent._id,
    amount,
    payment_method: toCleanString(payout.upiId) ? 'upi' : 'bank_transfer',
    payoutSnapshot: {
      bankName: toCleanString(payout.bankName),
      accountHolder: toCleanString(payout.accountHolder),
      accountNumber: toCleanString(payout.accountNumber),
      ifscCode: toCleanString(payout.ifscCode),
      upiId: toCleanString(payout.upiId),
    },
    notes: toCleanString(req.body?.notes),
  });

  res.status(201).json({ success: true, data: serializeAgentWithdrawal(request.toObject()) });
};

export const getAgentReferralSummary = async (req, res) => {
  await syncPendingSubAgentReferralRewards(req.auth.sub);

  const agent = await Agent.findById(req.auth.sub).lean();
  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  const referralCode = agent.referralCode || '';
  const customerReferralLink = buildAgentReferralLink(req, referralCode);
  const agentReferralLink = buildAgentAgentReferralLink(req, referralCode);

  let customerQrDataUrl = '';
  let agentQrDataUrl = '';
  try {
    customerQrDataUrl = await QRCode.toDataURL(customerReferralLink, {
      width: 320,
      margin: 2,
      color: { dark: '#143a5a', light: '#ffffff' },
    });
    agentQrDataUrl = await QRCode.toDataURL(agentReferralLink, {
      width: 320,
      margin: 2,
      color: { dark: '#0d6aa8', light: '#ffffff' },
    });
  } catch (qrErr) {
    console.warn('QR generation error in getAgentReferralSummary:', qrErr);
  }

  const [referredUsers, referredAgents, settingDoc, wallet] = await Promise.all([
    User.find({ referredByAgent: agent._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('name phone email createdAt')
      .lean(),
    Agent.find({ referredByAgent: agent._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('name phone email kycStatus status createdAt referralRewardPaid metrics')
      .lean(),
    AdminBusinessSetting.findOne({ scope: 'default' }).lean(),
    AgentWallet.findOne({ agentId: agent._id }).lean(),
  ]);

  const agentReferralSettings = {
    ...DEFAULT_AGENT_REFERRAL_SETTINGS,
    ...(settingDoc?.referral?.agent || {}),
  };

  const walletTxs = Array.isArray(wallet?.transactions) ? wallet.transactions : [];
  const referralBonusAmount = roundMoney(
    walletTxs
      .filter((t) => t.kind === 'credit' && ['referral_agent', 'referral_welcome'].includes(t.source))
      .reduce((sum, t) => sum + Number(t.amount || 0), 0)
  );
  const overrideCommissionAmount = roundMoney(
    walletTxs
      .filter((t) => t.kind === 'credit' && t.source === 'agent_override_commission')
      .reduce((sum, t) => sum + Number(t.amount || 0), 0)
  );

  const subAgentEarnings = roundMoney(
    referralBonusAmount + overrideCommissionAmount || Number(agent.metrics?.agentReferralEarnings || 0)
  );

  // Compute stats for each referred customer
  const userIds = referredUsers.map((u) => u._id);
  const [customerRides, customerBuses, customerPools] = await Promise.all([
    userIds.length > 0
      ? Ride.find({
          $or: [{ 'agentMeta.customerId': { $in: userIds } }, { userId: { $in: userIds } }],
          status: { $ne: 'cancelled' },
        })
          .select('userId agentMeta fare')
          .lean()
      : [],
    userIds.length > 0
      ? BusBooking.find({
          $or: [{ 'agentMeta.customerId': { $in: userIds } }, { userId: { $in: userIds } }],
          status: { $ne: 'cancelled' },
          'agentMeta.commissionReversed': { $ne: true },
        })
          .select('userId agentMeta amount')
          .lean()
      : [],
    userIds.length > 0
      ? PoolingBooking.find({
          $or: [{ 'agentMeta.customerId': { $in: userIds } }, { user: { $in: userIds } }],
          bookingStatus: { $ne: 'cancelled' },
          'agentMeta.commissionReversed': { $ne: true },
        })
          .select('user agentMeta fare')
          .lean()
      : [],
  ]);

  const customerBookingsByUser = new Map();
  const customerCommissionByUser = new Map();

  const registerUserBooking = (uId, comm) => {
    const key = String(uId || '');
    if (!key) return;
    customerBookingsByUser.set(key, (customerBookingsByUser.get(key) || 0) + 1);
    customerCommissionByUser.set(key, roundMoney((customerCommissionByUser.get(key) || 0) + Number(comm || 0)));
  };

  customerRides.forEach((r) => {
    const uId = r.agentMeta?.customerId || r.userId;
    registerUserBooking(uId, r.agentMeta?.commissionAmount);
  });
  customerBuses.forEach((b) => {
    const uId = b.agentMeta?.customerId || b.userId;
    registerUserBooking(uId, b.agentMeta?.commissionAmount);
  });
  customerPools.forEach((p) => {
    const uId = p.agentMeta?.customerId || p.user;
    registerUserBooking(uId, p.agentMeta?.commissionAmount);
  });

  const customerReferralCommission = roundMoney(
    [...customerRides, ...customerBuses, ...customerPools].reduce(
      (sum, item) => sum + Number(item.agentMeta?.commissionAmount || 0),
      0
    )
  );
  const totalCustomerBookings = customerRides.length + customerBuses.length + customerPools.length;
  const totalReferralEarnings = roundMoney(customerReferralCommission + subAgentEarnings);

  res.json({
    success: true,
    data: {
      referralCode,
      customerReferralLink,
      customerQrValue: customerReferralLink,
      customerQrDataUrl,
      agentReferralLink,
      agentQrValue: agentReferralLink,
      agentQrDataUrl,
      referralLink: customerReferralLink,
      qrValue: customerReferralLink,
      qrDataUrl: customerQrDataUrl,
      metrics: {
        ...(agent.metrics || {}),
        customerReferralCommission,
        agentReferralEarnings: subAgentEarnings,
        totalReferralEarnings,
        totalCustomers: Math.max(referredUsers.length, Number(agent.metrics?.totalCustomers || 0)),
        totalReferredBookings: totalCustomerBookings,
      },
      settings: {
        agent_to_user_enabled: agentReferralSettings.agent_to_user_enabled !== false,
        agent_to_agent_enabled: agentReferralSettings.agent_to_agent_enabled !== false,
        agent_referral_bonus: Number(agentReferralSettings.agent_referral_bonus || 0),
        welcome_bonus: Number(agentReferralSettings.welcome_bonus || 0),
        override_commission_enabled: Boolean(agentReferralSettings.override_commission_enabled),
        override_commission_rate: Number(agentReferralSettings.override_commission_rate || 0),
      },
      referredUsers: referredUsers.map((user) => ({
        id: String(user._id),
        name: user.name || '',
        phone: user.phone || '',
        email: user.email || '',
        createdAt: user.createdAt || null,
        totalBookings: customerBookingsByUser.get(String(user._id)) || 0,
        totalCommissionEarned: customerCommissionByUser.get(String(user._id)) || 0,
      })),
      referredAgents: referredAgents.map((subAgent) => ({
        id: String(subAgent._id),
        name: subAgent.name || '',
        phone: subAgent.phone || '',
        email: subAgent.email || '',
        kycStatus: subAgent.kycStatus || 'pending',
        status: subAgent.status || 'inactive',
        createdAt: subAgent.createdAt || null,
        referralRewardPaid: Boolean(subAgent.referralRewardPaid),
        totalCustomers: Number(subAgent.metrics?.totalCustomers || 0),
        totalBookings: Number(subAgent.metrics?.directRideBookings || 0) + Number(subAgent.metrics?.directBusBookings || 0),
      })),
    },
  });
};

// Commission actually credited per channel, summed from the bookings and wallet transactions
// so the dashboard cannot drift from what was paid into the wallet.
const summariseAgentCommission = async (agentId) => {
  const agentObjectId = new mongoose.Types.ObjectId(String(agentId));
  const referredUsers = await User.find({ referredByAgent: agentObjectId }).select('_id').lean();
  const referredUserIds = referredUsers.map((u) => u._id);

  const baseMatch = {
    $or: [
      { 'agentMeta.bookedByAgentId': agentObjectId },
      ...(referredUserIds.length > 0
        ? [
            { 'agentMeta.customerId': { $in: referredUserIds } },
            { userId: { $in: referredUserIds } },
          ]
        : []),
    ],
  };

  const poolBaseMatch = {
    $or: [
      { 'agentMeta.bookedByAgentId': agentObjectId },
      ...(referredUserIds.length > 0
        ? [
            { 'agentMeta.customerId': { $in: referredUserIds } },
            { user: { $in: referredUserIds } },
          ]
        : []),
    ],
  };

  const group = {
    _id: {
      $cond: [
        { $eq: ['$agentMeta.commissionMode', 'referral'] },
        'referral',
        {
          $cond: [
            { $eq: ['$agentMeta.commissionMode', 'direct'] },
            'direct',
            {
              $cond: [
                { $in: ['$userId', referredUserIds] },
                'referral',
                'direct',
              ],
            },
          ],
        },
      ],
    },
    commission: { $sum: '$agentMeta.commissionAmount' },
    bookings: { $sum: 1 },
  };

  const poolGroup = {
    _id: {
      $cond: [
        { $eq: ['$agentMeta.commissionMode', 'referral'] },
        'referral',
        {
          $cond: [
            { $eq: ['$agentMeta.commissionMode', 'direct'] },
            'direct',
            {
              $cond: [
                { $in: ['$user', referredUserIds] },
                'referral',
                'direct',
              ],
            },
          ],
        },
      ],
    },
    commission: { $sum: '$agentMeta.commissionAmount' },
    bookings: { $sum: 1 },
  };

  const [rideRows, busRows, poolRows, entertainmentRows, wallet] = await Promise.all([
    Ride.aggregate([{ $match: { ...baseMatch, status: { $ne: 'cancelled' } } }, { $group: group }]),
    BusBooking.aggregate([{ $match: { ...baseMatch, status: { $ne: 'cancelled' }, 'agentMeta.commissionReversed': { $ne: true } } }, { $group: group }]),
    PoolingBooking.aggregate([{ $match: { ...poolBaseMatch, bookingStatus: { $ne: 'cancelled' }, 'agentMeta.commissionReversed': { $ne: true } } }, { $group: poolGroup }]),
    // Entertainment commission always names the agent on the booking. A cancelled
    // booking keeps the share of commission matching the part that was not refunded.
    EntertainmentBooking.aggregate([
      { $match: { 'agentMeta.bookedByAgentId': agentObjectId, status: { $in: ['confirmed', 'cancelled'] }, 'agentMeta.commissionAmount': { $gt: 0 } } },
      {
        $project: {
          mode: { $cond: [{ $eq: ['$agentMeta.commissionMode', 'referral'] }, 'referral', 'direct'] },
          confirmed: { $cond: [{ $eq: ['$status', 'confirmed'] }, 1, 0] },
          netCommission: {
            $cond: [
              { $eq: ['$status', 'cancelled'] },
              {
                $multiply: [
                  '$agentMeta.commissionAmount',
                  { $max: [0, { $subtract: [1, { $divide: ['$cancellation.refundAmount', { $max: ['$amount', 1] }] }] }] },
                ],
              },
              '$agentMeta.commissionAmount',
            ],
          },
        },
      },
      { $group: { _id: '$mode', commission: { $sum: '$netCommission' }, bookings: { $sum: '$confirmed' } } },
    ]),
    AgentWallet.findOne({ agentId: agentObjectId }).lean(),
  ]);

  const pick = (rows, mode) => {
    const row = rows.find((item) => String(item._id || 'direct') === mode);
    return { commission: roundMoney(row?.commission || 0), bookings: Number(row?.bookings || 0) };
  };

  const txs = Array.isArray(wallet?.transactions) ? wallet.transactions : [];
  const referralBonusTxs = txs.filter((t) => t.kind === 'credit' && ['referral_agent', 'referral_welcome'].includes(t.source));
  const overrideCommissionTxs = txs.filter((t) => t.kind === 'credit' && t.source === 'agent_override_commission');

  const referralBonusAmount = roundMoney(referralBonusTxs.reduce((sum, t) => sum + Number(t.amount || 0), 0));
  const overrideCommissionAmount = roundMoney(overrideCommissionTxs.reduce((sum, t) => sum + Number(t.amount || 0), 0));

  const channels = {
    directRides: pick(rideRows, 'direct'),
    referralRides: pick(rideRows, 'referral'),
    directBuses: pick(busRows, 'direct'),
    referralBuses: pick(busRows, 'referral'),
    directPooling: pick(poolRows, 'direct'),
    referralPooling: pick(poolRows, 'referral'),
    directEntertainment: pick(entertainmentRows, 'direct'),
    referralEntertainment: pick(entertainmentRows, 'referral'),
    referralBonuses: { commission: referralBonusAmount, bookings: referralBonusTxs.length },
    overrideCommission: { commission: overrideCommissionAmount, bookings: overrideCommissionTxs.length },
  };

  const customerReferralCommission = roundMoney(
    channels.referralRides.commission + channels.referralBuses.commission + channels.referralPooling.commission
    + channels.referralEntertainment.commission
  );
  const totalReferralEarnings = roundMoney(
    customerReferralCommission + referralBonusAmount + overrideCommissionAmount
  );
  const totalCommission = roundMoney(
    channels.directRides.commission +
    channels.directBuses.commission +
    channels.directPooling.commission +
    channels.directEntertainment.commission +
    totalReferralEarnings
  );
  const totalBookings =
    channels.directRides.bookings +
    channels.referralRides.bookings +
    channels.directBuses.bookings +
    channels.referralBuses.bookings +
    channels.directPooling.bookings +
    channels.referralPooling.bookings +
    channels.directEntertainment.bookings +
    channels.referralEntertainment.bookings;

  return {
    channels,
    customerReferralCommission,
    totalReferralEarnings,
    totalCommission,
    totalBookings,
  };
};

export const getAgentDashboard = async (req, res) => {
  await syncPendingSubAgentReferralRewards(req.auth.sub);

  const [agent, wallet, commission] = await Promise.all([
    Agent.findById(req.auth.sub).lean(),
    listAgentWalletTransactions(req.auth.sub),
    summariseAgentCommission(req.auth.sub),
  ]);

  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  const agentObjectId = new mongoose.Types.ObjectId(String(req.auth.sub));
  const referredUsers = await User.find({ referredByAgent: agentObjectId }).select('_id').lean();
  const referredUserIds = referredUsers.map((u) => u._id);

  const rideFilter = {
    $or: [
      { 'agentMeta.bookedByAgentId': agentObjectId },
      ...(referredUserIds.length > 0
        ? [
            { 'agentMeta.customerId': { $in: referredUserIds } },
            { userId: { $in: referredUserIds } },
          ]
        : []),
    ],
  };

  const [rides, buses] = await Promise.all([
    Ride.find(rideFilter)
      .sort({ createdAt: -1 })
      .limit(5)
      .lean(),
    BusBooking.find(rideFilter)
      .sort({ createdAt: -1 })
      .limit(5)
      .lean(),
  ]);

  res.json({
    success: true,
    data: {
      profile: createAgentSessionPayload(agent).agent,
      wallet,
      recentRides: rides.map(serializeAgentRideBooking),
      recentBusBookings: buses.map(serializeAgentBusBooking),
      commission,
      quickStats: {
        totalDirectRideBookings: Number(agent.metrics?.directRideBookings || 0),
        totalReferredRideBookings: Number(agent.metrics?.referredRideBookings || 0),
        totalDirectBusBookings: Number(agent.metrics?.directBusBookings || 0),
        totalReferredBusBookings: Number(agent.metrics?.referredBusBookings || 0),
        totalCustomers: Math.max(referredUsers.length, Number(agent.metrics?.totalCustomers || 0)),
        totalReferralEarnings: commission.totalReferralEarnings || 0,
        customerReferralCommission: commission.customerReferralCommission || 0,
      },
    },
  });
};

export const listAgentBookings = async (req, res) => {
  const agentObjectId = new mongoose.Types.ObjectId(String(req.auth.sub));
  const referredUsers = await User.find({ referredByAgent: agentObjectId }).select('_id').lean();
  const referredUserIds = referredUsers.map((u) => u._id);

  const rideFilter = {
    $or: [
      { 'agentMeta.bookedByAgentId': agentObjectId },
      ...(referredUserIds.length > 0
        ? [
            { 'agentMeta.customerId': { $in: referredUserIds } },
            { userId: { $in: referredUserIds } },
          ]
        : []),
    ],
  };

  const poolFilter = {
    $or: [
      { 'agentMeta.bookedByAgentId': agentObjectId },
      ...(referredUserIds.length > 0
        ? [
            { 'agentMeta.customerId': { $in: referredUserIds } },
            { user: { $in: referredUserIds } },
          ]
        : []),
    ],
  };

  const [rides, buses, pooling] = await Promise.all([
    Ride.find(rideFilter).sort({ createdAt: -1 }).lean(),
    BusBooking.find(rideFilter).sort({ createdAt: -1 }).lean(),
    PoolingBooking.find(poolFilter)
      .sort({ createdAt: -1 })
      .populate('route', 'routeName originLabel destinationLabel')
      .populate('user', 'name phone')
      .lean(),
  ]);

  const serializedRides = rides.map(serializeAgentRideBooking);
  const serializedBuses = buses.map(serializeAgentBusBooking);
  const serializedPooling = pooling.map(serializeAgentPoolingBooking);
  const everything = [...serializedRides, ...serializedBuses, ...serializedPooling];
  const activeBookings = everything.filter(
    (item) => String(item.status || '').toLowerCase() !== 'cancelled'
  );

  res.json({
    success: true,
    data: {
      rides: serializedRides,
      buses: serializedBuses,
      pooling: serializedPooling,
      summary: {
        totalBookings: activeBookings.length,
        totalCommission: roundMoney(
          activeBookings.reduce((sum, item) => sum + Number(item.commissionAmount || 0), 0),
        ),
        totalBookingValue: roundMoney(
          activeBookings.reduce((sum, item) => sum + Number(item.amount || 0), 0),
        ),
      },
    },
  });
};

export const resolveAgentCustomer = async (req, res) => {
  const agent = await Agent.findById(req.auth.sub);
  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  const customer = await withMongoSession((session) =>
    resolveOrCreateCustomer({
      agent,
      customer: req.body,
      session,
    }));

  res.status(201).json({
    success: true,
    data: serializeCustomer(customer),
  });
};

export const createAgentRideBooking = async (req, res) => {
  const agent = await Agent.findById(req.auth.sub);
  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  const customer = await withMongoSession((session) =>
    resolveOrCreateCustomer({
      agent,
      customer: req.body?.customer || {},
      session,
    }));

  // Dispatch and fare validation both depend on the real trip coordinates, so a
  // booking without them is rejected instead of being placed at a made-up spot.
  if (!req.body?.pickup || !req.body?.drop) {
    throw new ApiError(400, 'pickup and drop coordinates are required');
  }

  const vehicleTypeId = req.body?.vehicleTypeId;
  if (!vehicleTypeId || !mongoose.Types.ObjectId.isValid(vehicleTypeId)) {
    throw new ApiError(400, 'A valid vehicleTypeId is required');
  }

  const rawFare = Number(req.body?.fare || 0);
  const serviceType = String(req.body?.serviceType || 'ride').trim().toLowerCase();
  const isIntercity = serviceType === 'intercity';

  const ride = await createRideRecord({
    userId: customer._id,
    pickupCoords: normalizePoint(req.body.pickup, 'pickup'),
    dropCoords: normalizePoint(req.body.drop, 'drop'),
    pickupAddress: req.body?.pickupAddress || 'Pickup Location',
    dropAddress: req.body?.dropAddress || 'Drop Location',
    fare: rawFare,
    estimatedDistanceMeters: Number(req.body?.estimatedDistanceMeters || 0),
    estimatedDurationMinutes: Number(req.body?.estimatedDurationMinutes || 0),
    vehicleTypeId,
    vehicleTypeIds: req.body?.vehicleTypeIds,
    vehicleIconType: req.body?.vehicleIconType,
    vehicleIconUrl: req.body?.vehicleIconUrl,
    paymentMethod: req.body?.paymentMethod || 'cash',
    serviceType: isIntercity ? 'intercity' : (serviceType === 'spiritual' ? 'spiritual' : 'ride'),
    parcel: req.body?.parcel,
    intercity: req.body?.intercity || (isIntercity ? {
      fromCity: req.body?.fromCity || '',
      toCity: req.body?.toCity || '',
      tripType: req.body?.tripType || 'one_way',
      travelDate: req.body?.travelDate || '',
    } : undefined),
    promo_code: req.body?.promo_code,
    service_location_id: req.body?.service_location_id,
    transport_type: req.body?.transport_type || (isIntercity ? 'intercity' : 'taxi'),
    scheduledAt: req.body?.scheduledAt,
    bookingMode: req.body?.bookingMode,
    userMaxBidFare: req.body?.userMaxBidFare,
    bidStepAmount: req.body?.bidStepAmount,
    fareContext: req.body?.fareContext,
    agentMeta: {
      bookedByAgentId: agent._id,
      customerName: customer.name || '',
      customerPhone: customer.phone || '',
      customerId: customer._id,
      commissionMode: 'direct',
      referralCodeApplied: customer.referredByAgent ? agent.referralCode || '' : '',
    },
  });

  // The agent commission is credited when the ride completes (updateRideLifecycle),
  // on the final fare. Crediting here paid out for rides that were later cancelled.
  await startDispatchFlow(ride);
  const hydratedRide = await getRideDetails(ride._id);

  res.status(201).json({
    success: true,
    data: hydratedRide,
  });
};

export const listAgentAirports = async (_req, res) => {
  const airports = await Airport.find({ active: { $ne: false }, status: { $ne: 'inactive' } })
    .select('name code terminal address latitude longitude location')
    .sort({ name: 1 })
    .lean();

  res.json({
    success: true,
    data: airports
      .map((airport) => {
        const lng = Number(airport.location?.coordinates?.[0] ?? airport.longitude);
        const lat = Number(airport.location?.coordinates?.[1] ?? airport.latitude);
        return {
          id: String(airport._id),
          name: airport.name || '',
          code: airport.code || '',
          terminal: airport.terminal || '',
          address: airport.address || '',
          coords: Number.isFinite(lng) && Number.isFinite(lat) && (lng !== 0 || lat !== 0) ? [lng, lat] : null,
        };
      })
      .filter((airport) => airport.coords),
  });
};

export const listAgentPoolingRoutes = async (_req, res) => {
  const routes = await PoolingRoute.find({ status: 'active', active: { $ne: false } })
    .populate('assignedVehicleTypeIds')
    .sort({ createdAt: -1 })
    .lean();

  res.json({
    success: true,
    data: routes.map((r) => ({
      id: String(r._id),
      routeName: r.routeName || '',
      originLabel: r.originLabel || '',
      destinationLabel: r.destinationLabel || '',
      farePerSeat: Number(r.farePerSeat || 0),
      schedules: (Array.isArray(r.schedules) ? r.schedules : [])
        .filter((item) => String(item?.status || 'active') === 'active'),
      pickupPoints: Array.isArray(r.pickupPoints) ? r.pickupPoints : [],
      dropPoints: Array.isArray(r.dropPoints) ? r.dropPoints : [],
      stops: Array.isArray(r.stops) ? r.stops : [],
      vehicles: (Array.isArray(r.assignedVehicleTypeIds) ? r.assignedVehicleTypeIds : [])
        .filter((vehicle) => vehicle?._id && String(vehicle.status || '') === 'active')
        .map((vehicle) => ({
          id: String(vehicle._id),
          name: vehicle.name || '',
          vehicleNumber: vehicle.vehicleNumber || '',
          serviceTaxPercentage: Number(vehicle.serviceTaxPercentage || 0),
          blueprint: vehicle.blueprint || {},
        })),
    })),
  });
};

export const createAgentPoolingBooking = async (req, res) => {
  const agent = await Agent.findById(req.auth.sub);
  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  const requestedCustomer = req.body?.customer || {};
  const requestedCustomerPhone = normalizePhone(requestedCustomer?.phone);
  const customer = await withMongoSession((session) =>
    (/^\d{10}$/.test(requestedCustomerPhone)
      ? resolveOrCreateCustomer({
          agent,
          customer: requestedCustomer,
          session,
        })
      : createAnonymousWalkInCustomer({
          agent,
          session,
        })));

  // Same route/vehicle/schedule/seat/fare validation as a customer booking; the
  // fare always comes from the admin-configured route and vehicle, never the client.
  const context = await resolvePoolingBookingInput({ userId: String(customer._id), body: req.body });

  const booking = await persistPoolingBooking({
    context,
    paymentStatus: 'paid',
    payment: {
      provider: 'agent_desk',
      status: 'paid',
      paidAt: new Date(),
    },
    directAgentMeta: {
      bookedByAgentId: agent._id,
      customerId: customer._id,
      customerName: customer.name || '',
      customerPhone: customer.phone || '',
    },
  });

  res.status(201).json({
    success: true,
    data: serializeAgentPoolingBooking(booking),
  });
};

export const listAgentBusRoutes = async (_req, res) => {
  const items = await BusService.find({ status: 'active' })
    .select('route seatPrice variantPricing operatorName returnRoute returnRouteEnabled')
    .sort({ createdAt: -1 })
    .lean();

  const results = [];
  items.forEach((item) => {
    const allStops = Array.isArray(item.route?.stops) ? item.route.stops : [];
    const stopCities = [...new Set(allStops.map((s) => String(s.city || '').trim()).filter(Boolean))];

    results.push({
      id: String(item._id),
      fromCity: item.route?.originCity || '',
      toCity: item.route?.destinationCity || '',
      routeName: item.route?.routeName || '',
      operatorName: item.operatorName || '',
      startingPrice: Number(item.seatPrice || 0),
      variantPricing: item.variantPricing || null,
      stopCities,
      stops: allStops,
    });

    if (item.returnRouteEnabled && item.returnRoute) {
      const returnStops = Array.isArray(item.returnRoute?.stops) ? item.returnRoute.stops : [];
      const returnStopCities = [...new Set(returnStops.map((s) => String(s.city || '').trim()).filter(Boolean))];
      results.push({
        id: `${String(item._id)}-return`,
        busServiceId: String(item._id),
        fromCity: item.returnRoute?.originCity || item.route?.destinationCity || '',
        toCity: item.returnRoute?.destinationCity || item.route?.originCity || '',
        routeName: item.returnRoute?.routeName || '',
        operatorName: item.operatorName || '',
        startingPrice: Number(item.seatPrice || 0),
        variantPricing: item.variantPricing || null,
        stopCities: returnStopCities,
        stops: returnStops,
      });
    }
  });

  res.json({
    success: true,
    data: results,
  });
};

export const searchAgentBuses = async (req, res) => {
  const fromCity = toCleanString(req.query?.fromCity).toLowerCase();
  const toCity = toCleanString(req.query?.toCity).toLowerCase();
  const travelDate = normalizeBusTravelDate(req.query?.date);

  const buses = await BusService.find({ status: 'active' }).lean();

  const results = [];

  for (const busService of buses) {
    const schedules = Array.isArray(busService.schedules) ? busService.schedules : [];
    const origin = (busService.route?.originCity || '').toLowerCase();
    const destination = (busService.route?.destinationCity || '').toLowerCase();
    const allStops = Array.isArray(busService.route?.stops) ? busService.route.stops : [];

    const pickupCities = new Set([origin]);
    const dropCities = new Set([destination]);
    allStops.forEach((s) => {
      const c = String(s.city || '').trim().toLowerCase();
      if (!c) return;
      if (['pickup', 'both'].includes(s.stopType)) pickupCities.add(c);
      if (['drop', 'both'].includes(s.stopType)) dropCities.add(c);
    });

    const matchFrom = !fromCity || pickupCities.has(fromCity) || origin.includes(fromCity) || [...pickupCities].some((c) => c.includes(fromCity));
    const matchTo = !toCity || dropCities.has(toCity) || destination.includes(toCity) || [...dropCities].some((c) => c.includes(toCity));

    if (!matchFrom || !matchTo) continue;

    for (const schedule of schedules) {
      const seats = await searchBusSeatAvailability({
        busService,
        scheduleId: schedule.id,
        travelDate,
      });

      const { pickupStops, dropStops } = getBusServicePickupAndDropStops(busService, schedule);

      results.push({
        id: `${String(busService._id)}:${String(schedule.id)}`,
        busServiceId: String(busService._id),
        scheduleId: String(schedule.id || ''),
        travelDate,
        fromCity: busService.route?.originCity || '',
        toCity: busService.route?.destinationCity || '',
        routeName: busService.route?.routeName || '',
        busName: busService.busName || '',
        operatorName: busService.operatorName || '',
        departure: schedule.departureTime || '',
        arrival: schedule.arrivalTime || '',
        availableSeats: seats.filter((item) => item.status === 'available').length,
        price: Number(busService.seatPrice || 0),
        variantPricing: busService.variantPricing || null,
        pickupStops,
        dropStops,
      });
    }
  }

  res.json({
    success: true,
    data: results,
  });
};

export const getAgentBusSeatLayout = async (req, res) => {
  const busService = await BusService.findById(req.params.id).lean();
  if (!busService || String(busService.status || '') !== 'active') {
    throw new ApiError(404, 'Bus service not found');
  }

  const scheduleId = toCleanString(req.query?.scheduleId);
  const travelDate = normalizeBusTravelDate(req.query?.date);
  const schedule = findBusSchedule(busService, scheduleId);

  if (!schedule) {
    throw new ApiError(404, 'Bus schedule not found');
  }

  const seats = await searchBusSeatAvailability({
    busService,
    scheduleId,
    travelDate,
  });
  const seatStatusById = new Map(seats.map((seat) => [String(seat.id || ''), seat.status || 'available']));
  const normalizeDeck = (deckRows = []) =>
    deckRows.map((row) =>
      (Array.isArray(row) ? row : []).map((cell) => {
        if (!cell || cell.kind !== 'seat') {
          return cell;
        }

        const seatId = String(cell.id || '');
        return {
          ...cell,
          status: seatStatusById.get(seatId) || 'available',
        };
      }),
    );
  const blueprint = {
    templateKey: busService.blueprint?.templateKey || 'seater_2_2',
    lowerDeck: normalizeDeck(busService.blueprint?.lowerDeck || []),
    upperDeck: normalizeDeck(busService.blueprint?.upperDeck || []),
  };

  const { pickupStops, dropStops, allStops } = getBusServicePickupAndDropStops(busService, schedule);

  res.json({
    success: true,
    data: {
      busServiceId: String(busService._id),
      scheduleId,
      travelDate,
      availableSeats: seats.filter((seat) => seat.status === 'available').length,
      bus: {
        busServiceId: String(busService._id),
        scheduleId,
        travelDate,
        fromCity: busService.route?.originCity || '',
        toCity: busService.route?.destinationCity || '',
        routeName: busService.route?.routeName || '',
        busName: busService.busName || '',
        operatorName: busService.operatorName || '',
        serviceNumber: busService.serviceNumber || '',
        coachType: busService.coachType || '',
        busCategory: busService.busCategory || '',
        departure: schedule.departureTime || '',
        arrival: schedule.arrivalTime || '',
        price: Number(busService.seatPrice || 0),
        variantPricing: busService.variantPricing || null,
        fareCurrency: busService.fareCurrency || 'INR',
        pickupStops,
        dropStops,
        stops: allStops,
      },
      blueprint,
      seats,
      pickupStops,
      dropStops,
      stops: allStops,
    },
  });
};

export const createAgentBusBooking = async (req, res) => {
  const agent = await Agent.findById(req.auth.sub);
  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  const busServiceId = toCleanString(req.body?.busServiceId);
  const scheduleId = toCleanString(req.body?.scheduleId);
  const travelDate = normalizeBusTravelDate(req.body?.travelDate || req.body?.date);
  const seatIds = Array.isArray(req.body?.seatIds)
    ? [...new Set(req.body.seatIds.map((item) => toCleanString(item)).filter(Boolean))]
    : [];

  if (!mongoose.Types.ObjectId.isValid(busServiceId)) {
    throw new ApiError(400, 'Valid bus service is required');
  }
  if (!scheduleId || seatIds.length === 0) {
    throw new ApiError(400, 'scheduleId and seatIds are required');
  }

  const busService = await BusService.findById(busServiceId).lean();
  if (!busService || String(busService.status || '') !== 'active') {
    throw new ApiError(404, 'Active bus service not found');
  }

  const schedule = findBusSchedule(busService, scheduleId);
  if (!schedule) {
    throw new ApiError(404, 'Bus schedule not found');
  }

  const requestedCustomer = req.body?.customer || req.body?.passenger || {};
  const requestedCustomerPhone = normalizePhone(requestedCustomer?.phone);
  const customer = await withMongoSession((session) =>
    (/^\d{10}$/.test(requestedCustomerPhone)
      ? resolveOrCreateCustomer({
          agent,
          customer: requestedCustomer,
          session,
        })
      : createAnonymousWalkInCustomer({
          agent,
          session,
        })));

  const seats = await searchBusSeatAvailability({
    busService,
    scheduleId,
    travelDate,
  });
  const availableSeatMap = new Map(
    seats.filter((seat) => seat.status === 'available').map((seat) => [seat.id, seat]),
  );

  const invalidSeat = seatIds.find((seatId) => !availableSeatMap.has(seatId));
  if (invalidSeat) {
    throw new ApiError(409, `Seat ${invalidSeat} is not available`);
  }

  const { pickupStops, dropStops } = getBusServicePickupAndDropStops(busService, schedule);
  const requestedPickupStop = req.body?.pickupStop || null;
  const requestedDropStop = req.body?.dropStop || null;
  const requestedPickupStopId = toCleanString(req.body?.pickupStopId || requestedPickupStop?.id);
  const requestedDropStopId = toCleanString(req.body?.dropStopId || requestedDropStop?.id);

  let selectedPickupStop = null;
  if (requestedPickupStopId) {
    selectedPickupStop = pickupStops.find((s) => String(s.id) === requestedPickupStopId);
  }
  if (!selectedPickupStop && requestedPickupStop && typeof requestedPickupStop === 'object') {
    selectedPickupStop = requestedPickupStop;
  }
  if (!selectedPickupStop && pickupStops.length > 0) {
    selectedPickupStop = pickupStops[0];
  }

  let selectedDropStop = null;
  if (requestedDropStopId) {
    selectedDropStop = dropStops.find((s) => String(s.id) === requestedDropStopId);
  }
  if (!selectedDropStop && requestedDropStop && typeof requestedDropStop === 'object') {
    selectedDropStop = requestedDropStop;
  }
  if (!selectedDropStop && dropStops.length > 0) {
    selectedDropStop = dropStops[dropStops.length - 1];
  }

  const originCity = busService.route?.originCity || '';
  const destinationCity = busService.route?.destinationCity || '';
  const fromCity = selectedPickupStop?.city || toCleanString(req.body?.fromCity) || originCity;
  const toCity = selectedDropStop?.city || toCleanString(req.body?.toCity) || destinationCity;

  const amount = roundMoney(
    seatIds.reduce((sum, seatId) => sum + resolveBusSeatPrice(busService, availableSeatMap.get(seatId)), 0),
  );

  const booking = await withMongoSession(async (session) => {
    const created = await BusBooking.create(
      [{
        userId: customer._id,
        busServiceId: busService._id,
        bookingCode: createBusBookingCode(),
        scheduleId,
        travelDate,
        seatIds,
        seatLabels: seatIds.map((seatId) => availableSeatMap.get(seatId)?.label || seatId),
        passenger: {
          name: customer.name || '',
          phone: customer.phone || '',
          email: customer.email || '',
        },
        amount,
        bookingSource: 'agent',
        currency: busService.fareCurrency || 'INR',
        status: 'confirmed',
        routeSnapshot: {
          originCity,
          destinationCity,
          fromCity,
          toCity,
          pickupStop: {
            id: String(selectedPickupStop?.id || ''),
            city: selectedPickupStop?.city || fromCity,
            pointName: selectedPickupStop?.pointName || selectedPickupStop?.name || 'Boarding Point',
            time: selectedPickupStop?.time || selectedPickupStop?.departureTime || schedule?.departureTime || '',
          },
          dropStop: {
            id: String(selectedDropStop?.id || ''),
            city: selectedDropStop?.city || toCity,
            pointName: selectedDropStop?.pointName || selectedDropStop?.name || 'Dropping Point',
            time: selectedDropStop?.time || selectedDropStop?.arrivalTime || schedule?.arrivalTime || '',
          },
          departureTime: selectedPickupStop?.time || schedule?.departureTime || '',
          arrivalTime: selectedDropStop?.time || schedule?.arrivalTime || '',
          durationHours: busService.route?.durationHours || '',
          busName: busService.busName || '',
          operatorName: busService.operatorName || '',
          coachType: busService.coachType || '',
          busCategory: busService.busCategory || '',
          registrationNumber: busService.registrationNumber || '',
          driverName: busService.driverName || '',
          driverPhone: busService.driverPhone || '',
        },
        payment: {
          provider: 'agent_manual',
          orderId: '',
          paymentId: '',
          signature: '',
          status: 'paid',
          paidAt: new Date(),
        },
        agentMeta: {
          bookedByAgentId: agent._id,
          customerId: customer._id,
          customerName: customer.name || '',
          customerPhone: customer.phone || '',
          commissionMode: 'direct',
        },
        notes: toCleanString(req.body?.notes),
      }],
      { session },
    );

    const bookingDoc = created[0];
    await BusSeatHold.insertMany(
      seatIds.map((seatId) => ({
        busServiceId: busService._id,
        bookingId: bookingDoc._id,
        userId: customer._id,
        scheduleId,
        travelDate,
        seatId,
        holdToken: bookingDoc.bookingCode,
        status: 'booked',
        expiresAt: null,
      })),
      { session, ordered: true },
    );

    const commissionResult = await creditAgentCommission({
      agentId: agent._id,
      bookingType: 'bus',
      commissionMode: 'direct',
      grossAmount: amount,
      referenceKey: `agent:bus:${String(bookingDoc._id)}`,
      title: `Bus booking commission for ${bookingDoc.bookingCode}`,
      metadata: {
        bookingId: String(bookingDoc._id),
        bookingCode: bookingDoc.bookingCode,
        userId: String(customer._id),
      },
      session,
    });

    if (commissionResult) {
      bookingDoc.agentMeta = {
        ...(bookingDoc.agentMeta || {}),
        commissionAmount: commissionResult.transaction?.amount || 0,
        commissionCreditedAt: commissionResult.transaction?.createdAt || new Date(),
        commissionMode: 'direct',
      };
      await bookingDoc.save({ session });
    }

    return bookingDoc;
  });

  res.status(201).json({
    success: true,
    data: serializeAgentBusBooking(booking),
  });
};

export const saveAgentFcmToken = async (req, res) => {
  const agentId = req.auth.sub;
  const agent = await Agent.findById(agentId);
  
  if (!agent) {
    throw new ApiError(404, 'Agent not found');
  }

  const saved = assignPushTokenToEntity(agent, {
    token: req.body?.token || req.body?.fcmToken,
    platform: req.body?.platform,
  });

  await agent.save();

  res.json({
    success: true,
    message: 'Agent FCM token saved successfully',
    data: {
      platform: saved.platform,
      field: saved.fieldName,
    },
  });
};
