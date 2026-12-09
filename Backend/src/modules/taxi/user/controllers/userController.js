import crypto from 'node:crypto';
import mongoose from 'mongoose';
import QRCode from 'qrcode';
import { Env, StandardCheckoutClient, StandardCheckoutPayRequest } from '@phonepe-pg/pg-sdk-node';
import { ApiError } from '../../../../utils/ApiError.js';
import { User } from '../models/User.js';
import { UserWallet } from '../models/UserWallet.js';
import { AdminBusinessSetting } from '../../admin/models/AdminBusinessSetting.js';
import { Notification } from '../../admin/promotions/models/Notification.js';
import { BusService } from '../../admin/models/BusService.js';
import { Driver } from '../../driver/models/Driver.js';
import { Agent } from '../../agent/models/Agent.js';
import { creditAgentCommission, handleBusBookingCommissionReversal } from '../../agent/services/agentCommissionService.js';
import { comparePassword, hashPassword, signAccessToken } from '../services/authService.js';
import { env } from '../../../../config/env.js';
import { uploadDataUrlToCloudinary } from '../../../../utils/cloudinaryUpload.js';
import {
  createRazorpayRequestError,
  resolveConfiguredGatewayCredentials,
} from '../../services/paymentGatewayService.js';
import { getTransportRideSettings } from '../../services/transportSettingsService.js';
import {
  consumeUserSignupSession,
  requireVerifiedUserSignupSession,
  startUserOtp,
  verifyUserOtp,
} from '../services/userOtpService.js';
import { assignPushTokenToEntity } from '../../services/pushTokenService.js';
import { signBusCheckInToken } from '../../services/busCheckInTokenService.js';
import { BusSeatHold } from '../models/BusSeatHold.js';
import { BusBooking } from '../models/BusBooking.js';
import { RentalBookingRequest } from '../../admin/models/RentalBookingRequest.js';
import { RentalQuoteRequest } from '../../admin/models/RentalQuoteRequest.js';
import { RentalVehicleType } from '../../admin/models/RentalVehicleType.js';
import { ServiceStore } from '../../admin/models/ServiceStore.js';
import { SetPrice } from '../../admin/models/SetPrice.js';
import { applyDriverWalletAdjustment } from '../../driver/services/walletService.js';
import { emitToDriver } from '../../services/dispatchService.js';
import { sendPushNotificationToEntities } from '../../services/pushNotificationService.js';
import { buildRentalTrackingSnapshot, updateUserRentalTracking } from '../../services/rentalTrackingService.js';
import { listDriverServiceLocations } from '../../driver/services/serviceLocationService.js';
import { listServiceStores } from '../../admin/services/adminService.js';
import { applyGatewayPaymentOnce, claimGatewayPayment } from '../../services/paymentCaptureService.js';

import {
  getUserSubscriptionSummary,
  listCustomerSubscriptionPlans,
  purchaseUserSubscription,
} from '../services/subscriptionService.js';
import {
  buildPaymentRequestContext,
  logPaymentDiagnostic,
  summarizeCheckoutUrl,
  summarizePhonePeCredentialMeta,
  summarizePhonePePayload,
  summarizePhonePeRequestBody,
} from '../../services/paymentDiagnostics.js';

const VALID_GENDERS = new Set(['male', 'female', 'other', 'prefer-not-to-say', '']);

const toCleanString = (value) => String(value || '').trim();

const normalizePhone = (value) => {
  const digits = toCleanString(value).replace(/\D/g, '');
  return digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
};

const normalizeEmail = (value) => toCleanString(value).toLowerCase();
const normalizeReferralCode = (value) => toCleanString(value).toUpperCase();

const normalizeGender = (value) => {
  const gender = toCleanString(value).toLowerCase();
  return VALID_GENDERS.has(gender) ? gender : 'prefer-not-to-say';
};

const validatePhone = (phone) => {
  if (!/^\d{10}$/.test(phone)) {
    throw new ApiError(400, 'A valid 10-digit phone number is required');
  }
};

const validateName = (name) => {
  if (!name || name.length < 2 || name.length > 80) {
    throw new ApiError(400, 'name must be between 2 and 80 characters');
  }
};

const validateEmail = (email) => {
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError(400, 'A valid email address is required');
  }
};

const normalizeMoneyAmount = (value) => {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, 'amount must be a positive number');
  }
  return Math.round(amount * 100) / 100;
};

const ensureUserWallet = async (userId) => {
  if (!userId) return;
  await UserWallet.updateOne(
    { userId },
    { $setOnInsert: { userId, balance: 0, refundWallet: 0, transactions: [] } },
    { upsert: true },
  );
};

const serializeUserWalletTransaction = (entry = {}) => ({
  id: entry._id,
  kind: entry.kind,
  amount: Number(entry.amount || 0),
  title: entry.title || '',
  counterpartyPhone: entry.counterpartyPhone || '',
  createdAt: entry.createdAt || null,
});

const buildUserWalletPayload = (wallet) => {
  const transactions = Array.isArray(wallet?.transactions) ? wallet.transactions : [];

  return {
    balance: Number(wallet?.balance || 0),
    refundWallet: Number(wallet?.refundWallet || 0),
    currency: 'INR',
    recentTransactions: transactions
      .slice()
      .reverse()
      .map(serializeUserWalletTransaction),
  };
};

const resolveRazorpayCredentials = async () => {
  return resolveConfiguredGatewayCredentials('razor_pay');
};

const resolvePhonePeCredentials = async () => {
  return resolveConfiguredGatewayCredentials('phone_pay');
};

const isActiveEntity = (item = {}) =>
  item?.active !== false && String(item?.status || 'active').toLowerCase() === 'active';

export const listPublicServiceLocations = async (_req, res) => {
  const results = await listDriverServiceLocations();

  res.json({
    success: true,
    data: {
      results,
    },
  });
};

export const listPublicServiceStores = async (_req, res) => {
  const results = (await listServiceStores())
    .filter(isActiveEntity)
    .map((store) => {
      const resolvedServiceLocationId =
        store.service_location_id ||
        store.zone_id?.service_location_id ||
        null;

      return {
        _id: store._id,
        id: store.id || store._id,
        name: store.name || '',
        address: store.address || '',
        owner_name: store.owner_name || '',
        owner_phone: store.owner_phone || '',
        service_location_id: resolvedServiceLocationId,
        zone_id: store.zone_id,
        latitude: Number(store.latitude ?? null),
        longitude: Number(store.longitude ?? null),
        status: store.status || 'active',
        active: store.active !== false,
      };
    });

  res.json({
    success: true,
    data: {
      results,
    },
  });
};

const normalizeOriginCandidate = (value = '') => {
  const trimmedValue = String(value || '').trim();
  if (!trimmedValue || trimmedValue === '*') {
    return '';
  }

  try {
    return new URL(trimmedValue).origin.replace(/\/+$/, '');
  } catch {
    return '';
  }
};

const isPublicWebOrigin = (value = '') => {
  const origin = normalizeOriginCandidate(value);
  if (!origin) {
    return false;
  }

  try {
    const { protocol, hostname } = new URL(origin);
    if (!['http:', 'https:'].includes(protocol)) {
      return false;
    }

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
      if (!forwardedProto || !forwardedHost) {
        return '';
      }
      return normalizeOriginCandidate(`${forwardedProto}://${forwardedHost}`);
    })(),
    (() => {
      const host = String(req?.get?.('host') || '').trim();
      const proto =
        String(req?.protocol || '').trim() ||
        String(req?.get?.('x-forwarded-proto') || '').trim() ||
        'http';
      if (!host) {
        return '';
      }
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
    configuredOrigins[0] ||
    requestCandidates[0] ||
    'http://localhost:5173'
  ).replace(/\/+$/, '');
};

const getPhonePeApiBaseUrl = (environment = 'test') => (
  String(environment).trim().toLowerCase() === 'production'
    ? 'https://api.phonepe.com/apis/pg'
    : 'https://api-preprod.phonepe.com/apis/pg-sandbox'
);

const getPhonePeAuthUrl = (environment = 'test') => (
  String(environment).trim().toLowerCase() === 'production'
    ? 'https://api.phonepe.com/apis/identity-manager/v1/oauth/token'
    : 'https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token'
);

const phonePeAccessTokenCache = new Map();
const phonePeClientCache = new Map();

const getPhonePeCheckoutClient = ({
  clientId,
  clientSecret,
  clientVersion,
  environment,
}) => {
  const normalizedEnvironment = String(environment || 'test').trim().toLowerCase();
  const normalizedVersion = Number.parseInt(String(clientVersion || '1'), 10) || 1;
  const cacheKey = `${normalizedEnvironment}::${clientId}::${normalizedVersion}`;

  if (phonePeClientCache.has(cacheKey)) {
    return phonePeClientCache.get(cacheKey);
  }

  const client = StandardCheckoutClient.getInstance(
    clientId,
    clientSecret,
    normalizedVersion,
    normalizedEnvironment === 'production' ? Env.PRODUCTION : Env.SANDBOX,
  );

  phonePeClientCache.set(cacheKey, client);
  return client;
};

const getPhonePeAccessToken = async ({
  clientId,
  clientSecret,
  clientVersion,
  environment,
}) => {
  const cacheKey = `${String(environment).trim().toLowerCase()}::${clientId}::${clientVersion}`;
  const cachedToken = phonePeAccessTokenCache.get(cacheKey);
  const nowEpochSeconds = Math.floor(Date.now() / 1000);

  if (cachedToken?.accessToken && Number(cachedToken.expiresAt || 0) - 60 > nowEpochSeconds) {
    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user',
      stage: 'auth-cache-hit',
      ...summarizePhonePeCredentialMeta({ clientId, clientVersion, environment }),
    });
    return cachedToken.accessToken;
  }

  const requestBody = new URLSearchParams({
    client_id: clientId,
    client_version: clientVersion,
    client_secret: clientSecret,
    grant_type: 'client_credentials',
  });

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user',
    stage: 'auth-request',
    ...summarizePhonePeCredentialMeta({ clientId, clientVersion, environment }),
  });

  const response = await fetch(getPhonePeAuthUrl(environment), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: requestBody.toString(),
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.access_token) {
    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user',
      stage: 'auth-failed',
      level: 'error',
      statusCode: response.status || 502,
      ...summarizePhonePeCredentialMeta({ clientId, clientVersion, environment }),
      response: summarizePhonePePayload(payload || {}),
    });
    throw new ApiError(
      response.status || 502,
      payload?.message || payload?.error_description || payload?.error || 'PhonePe authorization failed',
    );
  }

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user',
    stage: 'auth-success',
    statusCode: response.status || 200,
    expiresAt: Number(payload.expires_at || nowEpochSeconds + 300),
    ...summarizePhonePeCredentialMeta({ clientId, clientVersion, environment }),
  });

  phonePeAccessTokenCache.set(cacheKey, {
    accessToken: String(payload.access_token),
    expiresAt: Number(payload.expires_at || nowEpochSeconds + 300),
  });

  return String(payload.access_token);
};

const phonePeRequest = async ({
  method,
  path,
  body,
  clientId,
  clientSecret,
  clientVersion,
  environment,
}) => {
  const normalizedMethod = String(method || 'GET').trim().toUpperCase();
  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user',
    stage: 'api-request',
    method: normalizedMethod,
    path,
    ...summarizePhonePeCredentialMeta({ clientId, clientVersion, environment }),
    request: summarizePhonePeRequestBody(body || {}),
  });
  const client = getPhonePeCheckoutClient({
    clientId,
    clientSecret,
    clientVersion,
    environment,
  });

  try {
    let payload = null;

    if (normalizedMethod === 'POST' && path === '/checkout/v2/pay') {
      const merchantOrderId = String(body?.merchantOrderId || '').trim();
      const amount = Number(body?.amount || 0);
      const redirectUrl = String(body?.paymentFlow?.merchantUrls?.redirectUrl || '').trim();

      if (!merchantOrderId || !amount || !redirectUrl) {
        throw new ApiError(400, 'PhonePe merchant order id, amount, and redirect URL are required');
      }

      const request = StandardCheckoutPayRequest.builder()
        .merchantOrderId(merchantOrderId)
        .amount(amount)
        .redirectUrl(redirectUrl)
        .build();

      payload = await client.pay(request);
    } else if (normalizedMethod === 'GET' && path.includes('/checkout/v2/order/')) {
      const orderMatch = path.match(/\/checkout\/v2\/order\/([^/]+)\/status/i);
      const merchantOrderId = decodeURIComponent(orderMatch?.[1] || '').trim();

      if (!merchantOrderId) {
        throw new ApiError(400, 'PhonePe merchant order id is required');
      }

      payload = await client.getOrderStatus(merchantOrderId);
    } else {
      throw new ApiError(400, `Unsupported PhonePe operation: ${normalizedMethod} ${path}`);
    }

    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user',
      stage: 'api-success',
      method: normalizedMethod,
      path,
      statusCode: 200,
      ...summarizePhonePeCredentialMeta({ clientId, clientVersion, environment }),
      response: summarizePhonePePayload(payload || {}),
    });

    return payload;
  } catch (error) {
    const payload = error?.response || error?.payload || error?.data || null;
    const statusCode = Number(error?.statusCode || error?.status || 502);

    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user',
      stage: 'api-failed',
      level: 'error',
      method: normalizedMethod,
      path,
      statusCode,
      ...summarizePhonePeCredentialMeta({ clientId, clientVersion, environment }),
      response: summarizePhonePePayload(payload || {}),
      providerMessage:
        error?.message ||
        payload?.message ||
        payload?.responseCodeDescription ||
        payload?.detailedErrorCode ||
        '',
    });
    throw new ApiError(
      statusCode,
      error?.message || payload?.message || payload?.code || 'PhonePe request failed',
    );
  }
};

const razorpayRequest = async ({ method, path, body, keyId, keySecret }) => {
  const credentials = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw createRazorpayRequestError(response.status, payload);
  }

  return payload;
};

const BUS_HOLD_MINUTES = 10;
const BUS_DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const normalizeBusTravelDate = (value) => {
  const rawValue = toCleanString(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawValue)) {
    return rawValue;
  }

  const leadingDateMatch = rawValue.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/);
  if (leadingDateMatch) {
    return leadingDateMatch[1];
  }

  const parsed = new Date(rawValue);
  if (!Number.isNaN(parsed.getTime())) {
    const year = parsed.getFullYear();
    const month = String(parsed.getMonth() + 1).padStart(2, '0');
    const day = String(parsed.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  throw new ApiError(400, 'travelDate must be in YYYY-MM-DD format');
};

const tryNormalizeBusTravelDate = (...values) => {
  for (const value of values) {
    const rawValue = toCleanString(value);
    if (!rawValue) {
      continue;
    }

    try {
      return normalizeBusTravelDate(rawValue);
    } catch {
      continue;
    }
  }

  return '';
};

const getBusTravelDayLabel = (travelDate) => {
  const parsed = new Date(`${travelDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new ApiError(400, 'Invalid travelDate');
  }

  return BUS_DAY_LABELS[parsed.getUTCDay()];
};

const normalizeBusCity = (value) => toCleanString(value).toLowerCase();

const escapeRegex = (value = '') => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildBusCityRegex = (value) => new RegExp(`^${escapeRegex(toCleanString(value))}$`, 'i');

const flattenBusBlueprintSeats = (blueprint = {}) =>
  ['lowerDeck', 'upperDeck']
    .flatMap((deckKey) => (Array.isArray(blueprint?.[deckKey]) ? blueprint[deckKey] : []))
    .flatMap((row) => (Array.isArray(row) ? row : []))
    .filter((cell) => cell?.kind === 'seat' && cell?.id);

const resolveBusSeatPrice = (busService = {}, seat = {}) => {
  const variantPricing = busService?.variantPricing || {};
  const defaultPrice = Number(busService?.seatPrice || 0);
  const variantKey = String(seat?.variant || 'seat').trim().toLowerCase();
  const resolvedPrice = variantPricing?.[variantKey] ?? variantPricing?.seat ?? defaultPrice;

  return Number.isFinite(Number(resolvedPrice)) ? Number(resolvedPrice) : defaultPrice;
};

const doBusSegmentsOverlap = (from1, to1, from2, to2) => {
  const f1 = Number(from1 ?? 0);
  const t1 = Number(to1 ?? 0);
  const f2 = Number(from2 ?? 0);
  const t2 = Number(to2 ?? 0);
  return Math.max(f1, f2) < Math.min(t1, t2);
};

const getBusRouteAllStops = (routeData = {}) => {
  const stops = Array.isArray(routeData?.stops) ? routeData.stops : [];
  if (stops.length > 0) {
    return stops.map((s, idx) => ({
      id: s.id || `stop-${idx}`,
      stopIndex: Number.isFinite(Number(s.stopIndex)) ? Number(s.stopIndex) : idx,
      city: String(s.city || '').trim(),
      pointName: String(s.pointName || '').trim(),
      stopType: s.stopType || 'both',
      arrivalTime: s.arrivalTime || '',
      departureTime: s.departureTime || '',
      distanceFromOriginKm: Number(s.distanceFromOriginKm || 0),
      dayOffset: Number(s.dayOffset || 0),
    }));
  }

  const originCity = String(routeData?.originCity || '').trim();
  const destinationCity = String(routeData?.destinationCity || '').trim();

  return [
    {
      id: 'stop-origin',
      stopIndex: 0,
      city: originCity,
      pointName: originCity ? `${originCity} Boarding Point` : 'Boarding Point',
      stopType: 'pickup',
      arrivalTime: '',
      departureTime: '',
      distanceFromOriginKm: 0,
      dayOffset: 0,
    },
    {
      id: 'stop-destination',
      stopIndex: 1,
      city: destinationCity,
      pointName: destinationCity ? `${destinationCity} Dropping Point` : 'Dropping Point',
      stopType: 'drop',
      arrivalTime: '',
      departureTime: '',
      distanceFromOriginKm: Number(routeData?.distanceKm || 0),
      dayOffset: 0,
    },
  ];
};

const matchBusRouteSegment = (routeData = {}, requestedFromCity = '', requestedToCity = '') => {
  const allStops = getBusRouteAllStops(routeData);
  const normalizedFrom = normalizeBusCity(requestedFromCity);
  const normalizedTo = normalizeBusCity(requestedToCity);

  if (!normalizedFrom || !normalizedTo) {
    return { matched: false };
  }

  let fromStop = null;
  let toStop = null;

  for (const stop of allStops) {
    const stopCity = normalizeBusCity(stop.city);
    if (!fromStop && stopCity === normalizedFrom && ['pickup', 'both'].includes(stop.stopType)) {
      fromStop = stop;
    } else if (fromStop && stopCity === normalizedTo && ['drop', 'both'].includes(stop.stopType)) {
      toStop = stop;
      break;
    }
  }

  if (fromStop && toStop && fromStop.stopIndex < toStop.stopIndex) {
    return {
      matched: true,
      allStops,
      fromStop,
      toStop,
      fromStopIndex: fromStop.stopIndex,
      toStopIndex: toStop.stopIndex,
    };
  }

  return { matched: false };
};

const resolveBusSegmentFare = (busService = {}, routeData = {}, fromStopIndex = 0, toStopIndex = 1, seat = {}) => {
  const stageFares = Array.isArray(routeData?.stageFares) ? routeData.stageFares : [];
  const foundStage = stageFares.find(
    (sf) => Number(sf.fromStopIndex) === Number(fromStopIndex) && Number(sf.toStopIndex) === Number(toStopIndex),
  );

  const seatVariant = seat && seat.variant ? String(seat.variant).trim().toLowerCase() : null;

  if (foundStage) {
    const variantPricing = foundStage.variantPricing || {};
    if (seatVariant) {
      const price = Number(variantPricing?.[seatVariant] ?? foundStage.baseFare);
      if (Number.isFinite(price) && price > 0) {
        return price;
      }
    } else {
      // For route suggestions and search cards without a pre-selected seat:
      // Derive starting price from the lowest valid fare among active seat variants in blueprint
      const blueprintSeats = flattenBusBlueprintSeats(busService?.blueprint || {});
      const activeVariants = new Set(blueprintSeats.map((s) => String(s.variant || 'seat').trim().toLowerCase()));

      const candidatePrices = [];
      for (const v of activeVariants) {
        const p = Number(variantPricing?.[v]);
        if (Number.isFinite(p) && p > 0) {
          candidatePrices.push(p);
        }
      }

      const stageBase = Number(foundStage.baseFare);
      if (stageBase > 0 && (!activeVariants.size || activeVariants.has('seat'))) {
        candidatePrices.push(stageBase);
      }

      if (candidatePrices.length > 0) {
        return Math.min(...candidatePrices);
      }

      if (stageBase > 0) {
        return stageBase;
      }
    }
  }

  return resolveBusSeatPrice(busService, seat);
};

const findBusSchedule = (busService, scheduleId) =>
  (Array.isArray(busService?.schedules) ? busService.schedules : []).find(
    (item) => String(item?.id || '') === String(scheduleId || ''),
  );

const isScheduleAvailableOnDate = (schedule, travelDate) => {
  if (!schedule || String(schedule.status || 'active') !== 'active') {
    return false;
  }

  const activeDays = Array.isArray(schedule.activeDays) ? schedule.activeDays : [];
  if (activeDays.length === 0) {
    return true;
  }

  return activeDays.includes(getBusTravelDayLabel(travelDate));
};

const parseBusDateTime = (travelDate, timeValue) => {
  const date = tryNormalizeBusTravelDate(travelDate);
  const rawTime = toCleanString(timeValue);

  if (!date || !rawTime) {
    return null;
  }

  const dateMatch = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dateMatch) {
    return null;
  }

  const year = Number(dateMatch[1]);
  const monthIndex = Number(dateMatch[2]) - 1;
  const day = Number(dateMatch[3]);
  const createIstDate = (hours, minutes) => {
    if (
      !Number.isInteger(year) ||
      !Number.isInteger(monthIndex) ||
      !Number.isInteger(day) ||
      !Number.isInteger(hours) ||
      !Number.isInteger(minutes)
    ) {
      return null;
    }

    const utcMillis = Date.UTC(year, monthIndex, day, hours, minutes) - ((5 * 60) + 30) * 60 * 1000;
    const parsed = new Date(utcMillis);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };

  const time24Match = rawTime.match(/^(\d{1,2}):(\d{2})$/);
  if (time24Match) {
    const hours = Number(time24Match[1]);
    const minutes = Number(time24Match[2]);
    if (hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59) {
      return createIstDate(hours, minutes);
    }
  }

  const time12Match = rawTime.match(/^(\d{1,2}):(\d{2})\s*([AP]M)$/i);
  if (time12Match) {
    let hours = Number(time12Match[1]);
    const minutes = Number(time12Match[2]);
    const meridiem = time12Match[3].toUpperCase();

    if (hours >= 1 && hours <= 12 && minutes >= 0 && minutes <= 59) {
      if (meridiem === 'PM' && hours !== 12) hours += 12;
      if (meridiem === 'AM' && hours === 12) hours = 0;
      return createIstDate(hours, minutes);
    }
  }

  return null;
};

const normalizeBusCancellationRules = (rules = []) =>
  (Array.isArray(rules) ? rules : [])
    .map((rule, index) => ({
      id: toCleanString(rule?.id) || `rule-${index + 1}`,
      label: toCleanString(rule?.label) || `Rule ${index + 1}`,
      hoursBeforeDeparture: Math.max(0, Number(rule?.hoursBeforeDeparture || 0)),
      refundType: ['percentage', 'fixed', 'none'].includes(String(rule?.refundType || '').toLowerCase())
        ? String(rule.refundType).toLowerCase()
        : 'none',
      refundValue: Math.max(0, Number(rule?.refundValue || 0)),
      notes: toCleanString(rule?.notes),
    }))
    .sort((a, b) => b.hoursBeforeDeparture - a.hoursBeforeDeparture);

const computeBusCancellationQuote = ({ booking, busService, now = new Date(), travelDateOverride = '' }) => {
  const schedule = findBusSchedule(busService, booking?.scheduleId);
  const departureTime = schedule?.departureTime || booking?.routeSnapshot?.departureTime || '';
  const resolvedTravelDate = tryNormalizeBusTravelDate(
    travelDateOverride,
    booking?.travelDate,
  );
  const departureDateTime = parseBusDateTime(resolvedTravelDate, departureTime);
  const rules = normalizeBusCancellationRules(busService?.cancellationRules);
  const amount = Math.max(0, Number(booking?.amount || 0));

  if (!departureDateTime || Number.isNaN(departureDateTime.getTime())) {
    return {
      allowed: false,
      reason: 'Departure time is unavailable',
      departureDateTime: null,
      hoursBeforeDeparture: null,
      appliedRuleId: '',
      appliedRuleLabel: '',
      refundType: 'none',
      refundValue: 0,
      refundAmount: 0,
      chargeAmount: amount,
      notes: '',
    };
  }

  const hoursBeforeDeparture = Math.round((((departureDateTime.getTime() - now.getTime()) / 3600000) + Number.EPSILON) * 100) / 100;
  if (hoursBeforeDeparture <= 0) {
    return {
      allowed: false,
      reason: 'Bus departure time has passed',
      departureDateTime,
      hoursBeforeDeparture,
      appliedRuleId: '',
      appliedRuleLabel: '',
      refundType: 'none',
      refundValue: 0,
      refundAmount: 0,
      chargeAmount: amount,
      notes: '',
    };
  }

  const matchedRule = rules.find((rule) => hoursBeforeDeparture >= rule.hoursBeforeDeparture) || null;
  let refundAmount = 0;

  if (matchedRule) {
    if (matchedRule.refundType === 'percentage') {
      refundAmount = Math.round(amount * Math.min(100, matchedRule.refundValue) / 100 * 100) / 100;
    } else if (matchedRule.refundType === 'fixed') {
      refundAmount = Math.min(amount, Math.round(matchedRule.refundValue * 100) / 100);
    }
  }

  const chargeAmount = Math.max(0, Math.round((amount - refundAmount) * 100) / 100);

  return {
    allowed: true,
    reason: '',
    departureDateTime,
    hoursBeforeDeparture,
    appliedRuleId: matchedRule?.id || '',
    appliedRuleLabel: matchedRule?.label || '',
    refundType: matchedRule?.refundType || 'none',
    refundValue: matchedRule?.refundValue || 0,
    refundAmount,
    chargeAmount,
    notes: matchedRule?.notes || '',
  };
};

const buildBusPartialCancellationQuote = ({
  booking,
  busService,
  seatIds = [],
  now = new Date(),
  travelDateOverride = '',
}) => {
  const bookingSnapshot =
    booking && typeof booking.toObject === 'function'
      ? booking.toObject()
      : booking;
  const selectedSeatIds = [...new Set((Array.isArray(seatIds) ? seatIds : []).map((item) => toCleanString(item)).filter(Boolean))];
  const totalSeatIds = Array.isArray(bookingSnapshot?.seatIds)
    ? bookingSnapshot.seatIds.map((item) => toCleanString(item)).filter(Boolean)
    : [];
  const seatCount = totalSeatIds.length;
  const selectedCount = selectedSeatIds.length;

  if (seatCount === 0 || selectedCount === 0) {
    return {
      allowed: false,
      reason: 'No seats selected for cancellation',
      departureDateTime: null,
      hoursBeforeDeparture: null,
      appliedRuleId: '',
      appliedRuleLabel: '',
      refundType: 'none',
      refundValue: 0,
      refundAmount: 0,
      chargeAmount: 0,
      notes: '',
    };
  }

  const perSeatAmount = Math.round((Number(bookingSnapshot?.amount || 0) / seatCount) * 100) / 100;
  const partialAmount = Math.round(perSeatAmount * selectedCount * 100) / 100;

  return computeBusCancellationQuote({
    booking: {
      ...bookingSnapshot,
      amount: partialAmount,
    },
    busService,
    now,
    travelDateOverride,
  });
};

const ensureBusServiceEnabled = async () => {
  const transportSettings = await getTransportRideSettings();
  if (String(transportSettings.enable_bus_service || '0') !== '1') {
    throw new ApiError(403, 'Bus service is currently disabled');
  }
};

const ensureCashSeatBookingEnabled = async () => {
  const transportSettings = await getTransportRideSettings();
  if (String(transportSettings.enable_cash_seat_booking || '0') !== '1') {
    throw new ApiError(403, 'Cash payment is currently disabled for seat bookings');
  }
};

const cleanupExpiredBusSeatHolds = async () => {
  const now = new Date();

  const expiredBookings = await BusBooking.find({
    status: 'pending',
    expiresAt: { $lte: now },
  })
    .select('_id')
    .lean();

  if (expiredBookings.length > 0) {
    const bookingIds = expiredBookings.map((item) => item._id);
    await BusBooking.updateMany(
      { _id: { $in: bookingIds } },
      { $set: { status: 'expired' } },
    );
    await BusSeatHold.deleteMany({
      bookingId: { $in: bookingIds },
      status: 'held',
      expiresAt: { $lte: now },
    });
  }

  await BusSeatHold.deleteMany({
    status: 'held',
    expiresAt: { $lte: now },
  });
};

export const getIntercityPackageCatalog = async (_req, res) => {
  const items = await SetPrice.find({
    pricing_scope: 'package',
    active: 1,
    status: 'active',
    package_availability: 'available',
  })
    .populate('service_location_id', 'name service_location_name')
    .populate('package_type_id', 'name')
    .populate('package_vehicle_prices.vehicle_type', 'name capacity icon map_icon image icon_types dispatch_type')
    .sort({ package_destination: 1, createdAt: -1 })
    .lean();

  const results = items.map((item) => {
    const serviceLocation = item.service_location_id || {};
    const packageType = item.package_type_id || {};

    return {
      id: String(item._id),
      serviceLocationId: serviceLocation._id ? String(serviceLocation._id) : '',
      serviceLocationName: serviceLocation.name || serviceLocation.service_location_name || '',
      packageTypeId: packageType._id ? String(packageType._id) : '',
      packageTypeName: packageType.name || '',
      destination: String(item.package_destination || '').trim(),
      availability: String(item.package_availability || 'available').trim().toLowerCase(),
      vehicles: Array.isArray(item.package_vehicle_prices)
        ? item.package_vehicle_prices
            .filter((row) => row?.vehicle_type)
            .map((row, index) => ({
              id: `${String(item._id)}:${String(row.vehicle_type?._id || index)}`,
              vehicleTypeId: row.vehicle_type?._id ? String(row.vehicle_type._id) : '',
              vehicleName: row.vehicle_type?.name || 'Vehicle',
              capacity: Number(row.vehicle_type?.capacity || 0),
              icon: row.vehicle_type?.map_icon || row.vehicle_type?.icon || row.vehicle_type?.image || '',
              iconType: row.vehicle_type?.icon_types || row.vehicle_type?.name || '',
              dispatchType: String(row.vehicle_type?.dispatch_type || 'normal').trim().toLowerCase(),
              basePrice: Number(row.base_price ?? 0),
              roundTripPrice: Number(row.round_trip_price ?? 0),
              freeDistance: Number(row.free_distance ?? 0),
              distancePrice: Number(row.distance_price ?? 0),
              freeTime: Number(row.free_time ?? 0),
              timePrice: Number(row.time_price ?? 0),
              adminCommisionType: Number(row.admin_commision_type ?? 1),
              adminCommision: Number(row.admin_commision ?? 0),
              adminCommissionTypeFromDriver: Number(row.admin_commission_type_from_driver ?? 1),
              adminCommissionFromDriver: Number(row.admin_commission_from_driver ?? 0),
              adminCommissionTypeForOwner: Number(row.admin_commission_type_for_owner ?? 1),
              adminCommissionForOwner: Number(row.admin_commission_for_owner ?? 0),
              serviceTax: Number(row.service_tax ?? 0),
              cancellationFee: Number(row.cancellation_fee ?? 0),
            }))
        : [],
    };
  });

  res.json({
    success: true,
    results,
  });
};

const serializeBusSearchResult = ({
  busService = {},
  schedule = {},
  availableSeats = 0,
  travelDate = '',
  fromCity = '',
  toCity = '',
  fromStopIndex = 0,
  toStopIndex = 1,
  departureTime = '',
  arrivalTime = '',
  durationHours = '',
  stagePrice = null,
  pickupStop = null,
  dropStop = null,
  allStops = [],
  isReturnRoute = false,
}) => {
  const activeRoute = isReturnRoute && busService.returnRouteEnabled && busService.returnRoute
    ? busService.returnRoute
    : busService.route;

  const stageFares = Array.isArray(activeRoute?.stageFares) ? activeRoute.stageFares : [];
  const foundStage = stageFares.find(
    (sf) => Number(sf.fromStopIndex) === Number(fromStopIndex) && Number(sf.toStopIndex) === Number(toStopIndex),
  );

  const effectiveVariantPricing = foundStage?.variantPricing
    ? { ...(busService.variantPricing || {}), ...foundStage.variantPricing }
    : (busService.variantPricing || null);

  const price = Number.isFinite(Number(stagePrice)) && Number(stagePrice) > 0
    ? Number(stagePrice)
    : resolveBusSegmentFare(busService, activeRoute, fromStopIndex, toStopIndex);

  const depTime = departureTime || schedule?.departureTime || '';
  const arrTime = arrivalTime || schedule?.arrivalTime || '';
  const duration = durationHours || activeRoute?.durationHours || '';
  const seatsCount = Math.max(0, Number(availableSeats || 0));

  return {
    id: `${String(busService._id)}:${String(schedule?.id || '')}:${travelDate}:${fromStopIndex}:${toStopIndex}`,
    busServiceId: String(busService._id),
    scheduleId: String(schedule?.id || ''),
    travelDate,
    operator: busService.operatorName || '',
    operatorName: busService.operatorName || '',
    busName: busService.busName || '',
    type: busService.coachType || busService.busCategory || 'Bus',
    coachType: busService.coachType || '',
    busCategory: busService.busCategory || '',
    departure: depTime,
    departureTime: depTime,
    arrival: arrTime,
    arrivalTime: arrTime,
    duration,
    durationHours: duration,
    routeName: activeRoute?.routeName || `${fromCity || activeRoute?.originCity || ''} to ${toCity || activeRoute?.destinationCity || ''}`,
    fromCity: fromCity || activeRoute?.originCity || '',
    toCity: toCity || activeRoute?.destinationCity || '',
    fromStopIndex: Number(fromStopIndex || 0),
    toStopIndex: Number(toStopIndex || 1),
    pickupStop: pickupStop || null,
    dropStop: dropStop || null,
    allStops: Array.isArray(allStops) ? allStops : [],
    isReturnRoute: Boolean(isReturnRoute),
    seats: seatsCount,
    availableSeats: seatsCount,
    price,
    startingPrice: price,
    stagePrice: price,
    variantPricing: effectiveVariantPricing,
    fareCurrency: busService.fareCurrency || 'INR',
    rating: Number(busService.rating || 4.5),
    ratingCount: Number(busService.ratingCount || 12),
    hasLiveTracking: Boolean(busService.liveTracking?.enabled || busService.driverId),
    amenities: Array.isArray(busService.amenities) ? busService.amenities : [],
    cancellationPolicy: busService.cancellationPolicy || '',
    cancellationRules: Array.isArray(busService.cancellationRules) ? busService.cancellationRules : [],
    image: busService.image || '',
    coverImage: busService.coverImage || busService.image || '',
    galleryImages: Array.isArray(busService.galleryImages) ? busService.galleryImages : [],
    busColor: busService.busColor || '#f97316',
    driverName: busService.driverName || '',
    driverPhone: busService.driverPhone || '',
    boardingPolicy: busService.boardingPolicy || '',
    luggagePolicy: busService.luggagePolicy || '',
    route: activeRoute ? { ...activeRoute, stops: allStops.length > 0 ? allStops : (activeRoute.stops || []) } : null,
    stops: allStops.length > 0 ? allStops : (Array.isArray(activeRoute?.stops) ? activeRoute.stops : []),
  };
};

const serializeBusRouteSuggestion = (busService) => ({
  id: String(busService._id),
  fromCity: busService.route?.originCity || '',
  toCity: busService.route?.destinationCity || '',
  routeName: busService.route?.routeName || '',
  duration: busService.route?.durationHours || '',
  startingPrice: Number(busService.seatPrice || 0),
  variantPricing: busService.variantPricing || null,
  operator: busService.operatorName || '',
});

const getPrimaryBusStop = (busService, stopType = 'pickup') => {
  const stops = Array.isArray(busService?.route?.stops) ? busService.route.stops : [];
  const normalizedType = String(stopType || 'pickup').trim().toLowerCase();

  return stops.find((stop) => {
    const currentType = String(stop?.stopType || 'pickup').trim().toLowerCase();
    if (normalizedType === 'pickup') {
      return currentType === 'pickup' || currentType === 'both';
    }
    return currentType === 'drop' || currentType === 'both';
  }) || null;
};

const formatBusStopLabel = (stop = null, fallback = '') => {
  if (!stop) {
    return fallback;
  }

  return [
    toCleanString(stop.pointName),
    toCleanString(stop.city),
  ].filter(Boolean).join(', ') || fallback;
};

const serializeBusBooking = (booking, busService = null) => {
  const quote = busService ? computeBusCancellationQuote({ booking, busService }) : null;
  const schedule = busService ? findBusSchedule(busService, booking?.scheduleId) : null;
  const arrivalTime = schedule?.arrivalTime || booking?.routeSnapshot?.arrivalTime || '';
  const arrivalDateTime = parseBusDateTime(booking?.travelDate, arrivalTime);
  const tripCompleted = Boolean(arrivalDateTime && arrivalDateTime.getTime() < Date.now());
  const persistedCancellation = booking.cancellation || {};
  const cancelledSeats = Array.isArray(booking.cancelledSeats) ? booking.cancelledSeats : [];
  const cancelledSeatIdSet = new Set(
    cancelledSeats.map((item) => toCleanString(item?.seatId)).filter(Boolean),
  );
  const originalSeatIds = Array.isArray(booking.seatIds) ? booking.seatIds : [];
  const originalSeatLabels = Array.isArray(booking.seatLabels) ? booking.seatLabels : [];
  const activeSeats = originalSeatIds
    .map((seatId, index) => ({
      seatId,
      seatLabel: originalSeatLabels[index] || seatId,
    }))
    .filter((item) => !cancelledSeatIdSet.has(toCleanString(item.seatId)));
  const totalRefundedAmount = cancelledSeats.reduce(
    (sum, item) => sum + Math.max(0, Number(item?.refundAmount || 0)),
    0,
  );
  const totalChargedAmount = cancelledSeats.reduce(
    (sum, item) => sum + Math.max(0, Number(item?.chargeAmount || 0)),
    0,
  );
  const totalSeatCount = originalSeatIds.length;
  const activeSeatCount = activeSeats.length;
  const perSeatAmount = totalSeatCount > 0
    ? Math.round((Number(booking.amount || 0) / totalSeatCount) * 100) / 100
    : 0;
  const reviewEntry = Array.isArray(busService?.reviews)
    ? busService.reviews.find((item) => String(item?.bookingId || '') === String(booking?._id || ''))
    : null;
  const primaryPickupStop = busService ? getPrimaryBusStop(busService, 'pickup') : null;
  const primaryDropStop = busService ? getPrimaryBusStop(busService, 'drop') : null;

  return {
  id: String(booking._id),
  bookingCode: booking.bookingCode || '',
  status: booking.status || 'pending',
  bookingSource: booking.bookingSource || 'user',
  reservedByDriverId: booking.reservedByDriverId ? String(booking.reservedByDriverId) : '',
  travelDate: booking.travelDate || '',
  scheduleId: booking.scheduleId || '',
  seatIds: Array.isArray(booking.seatIds) ? booking.seatIds : [],
  seatLabels: Array.isArray(booking.seatLabels) ? booking.seatLabels : [],
  amount: Number(booking.amount || 0),
  currency: booking.currency || 'INR',
  passenger: booking.passenger || {},
  notes: booking.notes || '',
  payment: {
    provider: booking.payment?.provider || 'razorpay',
    orderId: booking.payment?.orderId || '',
    paymentId: booking.payment?.paymentId || '',
    status: booking.payment?.status || 'pending',
    paidAt: booking.payment?.paidAt || null,
  },
  cancelledAt: booking.cancelledAt || null,
  cancellation: {
    allowed: quote ? quote.allowed && String(booking.status || '') === 'confirmed' : Boolean(persistedCancellation.allowed),
    reason: quote?.reason || '',
    appliedRuleId: persistedCancellation.appliedRuleId || quote?.appliedRuleId || '',
    appliedRuleLabel: persistedCancellation.appliedRuleLabel || quote?.appliedRuleLabel || '',
    refundType: persistedCancellation.refundType || quote?.refundType || 'none',
    refundValue: Number(persistedCancellation.refundValue ?? quote?.refundValue ?? 0),
    hoursBeforeDeparture: Number(
      persistedCancellation.hoursBeforeDeparture ?? quote?.hoursBeforeDeparture ?? 0,
    ),
    refundAmount: Number(persistedCancellation.refundAmount ?? quote?.refundAmount ?? 0),
    chargeAmount: Number(persistedCancellation.chargeAmount ?? quote?.chargeAmount ?? 0),
    notes: persistedCancellation.notes || quote?.notes || '',
    departureDateTime: quote?.departureDateTime || null,
  },
  cancellationPolicy: {
    text: busService?.cancellationPolicy || '',
    rules: normalizeBusCancellationRules(busService?.cancellationRules),
  },
  review: {
    canRate: tripCompleted,
    tripCompleted,
    completedAt: arrivalDateTime || null,
    averageRating: Number(busService?.rating || 0),
    ratingCount: Number(busService?.ratingCount || 0),
    userRating: reviewEntry ? Number(reviewEntry.rating || 0) : 0,
    userComment: reviewEntry?.comment || '',
    reviewedAt: reviewEntry?.reviewedAt || null,
  },
  seatSummary: {
    total: totalSeatCount,
    active: activeSeatCount,
    cancelled: cancelledSeats.length,
  },
  activeSeatIds: activeSeats.map((item) => item.seatId),
  activeSeatLabels: activeSeats.map((item) => item.seatLabel),
  checkIn: {
    status: booking.checkIn?.status || 'pending',
    checkedInAt: booking.checkIn?.checkedInAt || null,
    checkedInByDriverId: booking.checkIn?.checkedInByDriverId
      ? String(booking.checkIn.checkedInByDriverId)
      : '',
    method: booking.checkIn?.method || '',
    lastScanAt: booking.checkIn?.lastScanAt || null,
  },
  canShowCheckInQr: String(booking.status || '') === 'confirmed' && activeSeatCount > 0,
  cancelledSeats: cancelledSeats.map((item) => ({
    seatId: item.seatId || '',
    seatLabel: item.seatLabel || item.seatId || '',
    cancelledAt: item.cancelledAt || null,
    refundAmount: Number(item.refundAmount || 0),
    chargeAmount: Number(item.chargeAmount || 0),
    refundStatus: item.refundStatus || '',
    refundId: item.refundId || '',
    refundProcessedAt: item.refundProcessedAt || null,
    notes: item.notes || '',
  })),
  totalRefundedAmount: Math.round(totalRefundedAmount * 100) / 100,
  totalChargedAmount: Math.round(totalChargedAmount * 100) / 100,
  perSeatAmount,
  hasPartialCancellation: cancelledSeats.length > 0 && activeSeatCount > 0,
  bus: {
    operator: booking.routeSnapshot?.operatorName || '',
    busName: booking.routeSnapshot?.busName || '',
    type: booking.routeSnapshot?.coachType || booking.routeSnapshot?.busCategory || 'Bus',
    departure: booking.routeSnapshot?.departureTime || '',
    arrival: booking.routeSnapshot?.arrivalTime || '',
    duration: booking.routeSnapshot?.durationHours || '',
    fromCity: booking.routeSnapshot?.originCity || '',
    toCity: booking.routeSnapshot?.destinationCity || '',
    registrationNumber: booking.routeSnapshot?.registrationNumber || busService?.registrationNumber || '',
    driverName: booking.routeSnapshot?.driverName || busService?.driverName || '',
    driverPhone: booking.routeSnapshot?.driverPhone || busService?.driverPhone || '',
    pickupLocation: formatBusStopLabel(primaryPickupStop, booking.routeSnapshot?.originCity || ''),
    dropLocation: formatBusStopLabel(primaryDropStop, booking.routeSnapshot?.destinationCity || ''),
    routeStops: Array.isArray(busService?.route?.stops) ? busService.route.stops : [],
  },
  createdAt: booking.createdAt || null,
  };
};

const serializeRentalQuoteRequest = (item = {}) => ({
  id: String(item._id || item.id || ''),
  vehicleTypeId: item.vehicleTypeId ? String(item.vehicleTypeId) : '',
  vehicleName: item.vehicleName || '',
  contactName: item.contactName || '',
  contactPhone: item.contactPhone || '',
  contactEmail: item.contactEmail || '',
  requestedHours: Number(item.requestedHours || 0),
  pickupDateTime: item.pickupDateTime || null,
  returnDateTime: item.returnDateTime || null,
  seatsNeeded: Number(item.seatsNeeded || 1),
  luggageNeeded: Number(item.luggageNeeded || 0),
  pickupLocation: item.pickupLocation || '',
  dropLocation: item.dropLocation || '',
  specialRequirements: item.specialRequirements || '',
  status: item.status || 'pending',
  adminQuotedAmount: Number(item.adminQuotedAmount || 0),
  adminNote: item.adminNote || '',
  createdAt: item.createdAt || null,
});

const serializeRentalBookingRequest = (item = {}) => ({
  id: String(item._id || item.id || ''),
  bookingReference: item.bookingReference || '',
  userId: item.userId ? String(item.userId) : '',
  vehicleTypeId: item.vehicleTypeId ? String(item.vehicleTypeId) : '',
  vehicleName: item.vehicleName || '',
  vehicleCategory: item.vehicleCategory || '',
  vehicleImage: item.vehicleImage || '',
  selectedPackage: {
    packageId: item.selectedPackage?.packageId || '',
    label: item.selectedPackage?.label || '',
    durationHours: Number(item.selectedPackage?.durationHours || 0),
    price: Number(item.selectedPackage?.price || 0),
    extraHourPrice: Number(item.selectedPackage?.extraHourPrice || 0),
  },
  serviceLocation: {
    locationId: item.serviceLocation?.locationId || '',
    name: item.serviceLocation?.name || '',
    address: item.serviceLocation?.address || '',
    city: item.serviceLocation?.city || '',
    latitude: item.serviceLocation?.latitude ?? null,
    longitude: item.serviceLocation?.longitude ?? null,
    distanceKm: item.serviceLocation?.distanceKm ?? null,
  },
  pickupDateTime: item.pickupDateTime || null,
  returnDateTime: item.returnDateTime || null,
  requestedHours: Number(item.requestedHours || 0),
  totalCost: Number(item.totalCost || 0),
  payableNow: Number(item.payableNow || 0),
  advancePaymentLabel: item.advancePaymentLabel || '',
  paymentStatus: item.paymentStatus || 'pending',
  paymentMethod: item.paymentMethod || '',
  paymentMethodLabel: item.paymentMethodLabel || '',
  payment: {
    provider: item.payment?.provider || '',
    status: item.payment?.status || '',
    amount: Number(item.payment?.amount || 0),
    currency: item.payment?.currency || 'INR',
    orderId: item.payment?.orderId || '',
    paymentId: item.payment?.paymentId || '',
    signature: item.payment?.signature || '',
  },
  contactName: item.contactName || '',
  contactPhone: item.contactPhone || '',
  contactEmail: item.contactEmail || '',
  kycCompleted: Boolean(item.kycCompleted),
  kycDocuments: {
    drivingLicense: {
      imageUrl: item.kycDocuments?.drivingLicense?.imageUrl || '',
      fileName: item.kycDocuments?.drivingLicense?.fileName || '',
      uploadedAt: item.kycDocuments?.drivingLicense?.uploadedAt || null,
    },
    aadhaarCard: {
      imageUrl: item.kycDocuments?.aadhaarCard?.imageUrl || '',
      fileName: item.kycDocuments?.aadhaarCard?.fileName || '',
      uploadedAt: item.kycDocuments?.aadhaarCard?.uploadedAt || null,
    },
  },
  assignedVehicle: {
    vehicleId: item.assignedVehicle?.vehicleId ? String(item.assignedVehicle.vehicleId) : '',
    name: item.assignedVehicle?.name || '',
    vehicleCategory: item.assignedVehicle?.vehicleCategory || '',
    image: item.assignedVehicle?.image || '',
  },
  status: item.status || 'pending',
  adminNote: item.adminNote || '',
  assignedAt: item.assignedAt || null,
  completionRequestedAt: item.completionRequestedAt || null,
  completedAt: item.completedAt || null,
  finalCharge: Number(item.finalCharge || 0),
  finalElapsedMinutes: Number(item.finalElapsedMinutes || 0),
  createdAt: item.createdAt || null,
  updatedAt: item.updatedAt || null,
  rentalTracking: buildRentalTrackingSnapshot(item),
});

const resolveRentalSelectedPackagePricing = (item = {}) => {
  const selectedPackage = item.selectedPackage || {};
  const normalizedPackageId = String(selectedPackage.packageId || '').trim();
  const vehiclePricing = Array.isArray(item.vehicleTypeId?.pricing) ? item.vehicleTypeId.pricing : [];
  const matchedPackage = vehiclePricing.find((entry) => String(entry?.id || entry?.packageId || '').trim() === normalizedPackageId);

  const includedHours = Math.max(
    Number(selectedPackage.durationHours || 0),
    Number(matchedPackage?.durationHours || 0),
    1,
  );
  const basePrice = Math.max(
    Number(selectedPackage.price || 0),
    Number(matchedPackage?.price || 0),
    0,
  );
  const extraHourPrice = Math.max(
    Number(selectedPackage.extraHourPrice || 0),
    Number(matchedPackage?.extraHourPrice || 0),
    0,
  );

  return {
    includedHours,
    basePrice,
    extraHourPrice,
  };
};

const computeRentalRideMetrics = (item = {}, endedAt = null) => {
  const startDate = item.assignedAt || item.pickupDateTime || item.createdAt;
  const startMs = startDate ? new Date(startDate).getTime() : NaN;
  const endMs = endedAt ? new Date(endedAt).getTime() : Date.now();
  const { includedHours, basePrice, extraHourPrice } = resolveRentalSelectedPackagePricing(item);
  const hourlyRate = includedHours > 0 ? basePrice / includedHours : 0;

  if (!Number.isFinite(startMs)) {
    return {
      hourlyRate: Math.max(0, hourlyRate),
      includedHours,
      basePrice,
      extraHourRate: extraHourPrice,
      elapsedMinutes: 0,
      elapsedHours: 0,
      currentCharge: Math.max(basePrice, Number(item.payableNow || 0)),
      remainingDue: Math.max(0, Math.max(basePrice, Number(item.payableNow || 0)) - Number(item.payableNow || 0)),
    };
  }

  const elapsedMs = Math.max(0, endMs - startMs);
  const elapsedMinutes = Math.max(0, Math.ceil(elapsedMs / 60000));
  const elapsedHours = elapsedMs / 3600000;
  const elapsedChargeWithinPackage = elapsedHours <= includedHours
    ? basePrice
    : basePrice + Math.ceil(Math.max(0, elapsedHours - includedHours)) * extraHourPrice;
  const uncappedCharge = Math.max(Number(item.payableNow || 0), elapsedChargeWithinPackage);
  const currentCharge = Math.round((uncappedCharge + Number.EPSILON) * 100) / 100;
  const remainingDue = Math.max(0, Math.round((currentCharge - Number(item.payableNow || 0) + Number.EPSILON) * 100) / 100);

  return {
    hourlyRate: Math.max(0, Math.round((hourlyRate + Number.EPSILON) * 100) / 100),
    includedHours,
    basePrice: Math.round((basePrice + Number.EPSILON) * 100) / 100,
    extraHourRate: Math.round((extraHourPrice + Number.EPSILON) * 100) / 100,
    elapsedMinutes,
    elapsedHours: Math.round((elapsedHours + Number.EPSILON) * 100) / 100,
    currentCharge,
    remainingDue,
  };
};

const resolveAuthenticatedUserObjectId = (req) => {
  const userId = String(req.auth?.sub || '').trim();
  return mongoose.Types.ObjectId.isValid(userId) ? userId : '';
};

const toPositiveInteger = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const buildPagination = ({ page = 1, limit = 10, total = 0 }) => {
  const safeLimit = Math.max(1, Number(limit) || 10);
  const safeTotal = Math.max(0, Number(total) || 0);
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeLimit));
  const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);

  return {
    page: safePage,
    limit: safeLimit,
    total: safeTotal,
    totalPages,
    hasNextPage: safePage < totalPages,
    hasPrevPage: safePage > 1,
  };
};

const toUserPayload = (user, options = {}) => ({
  id: user._id,
  name: user.name || '',
  phone: user.phone || '',
  email: user.email || '',
  gender: user.gender || '',
  profileImage: user.profileImage || '',
  referralCode: user.referralCode || '',
  referralCount: Number(user.referralCount || 0),
  referredByAgent: user.referredByAgent ? String(user.referredByAgent) : '',
  deletionRequestStatus: user.deletionRequest?.status || 'none',
  currentRideId: user.currentRideId || null,
  subscriptionSummary: options.subscriptionSummary || {
    activeCount: 0,
    hasUnlimitedPlan: false,
    availableRideCredits: 0,
    activePlans: [],
  },
});

const ensureUserCanLogin = (user) => {
  if (user.deletedAt || user.isActive === false || user.active === false) {
    throw new ApiError(403, 'User account is not active');
  }
};

const canRestoreUserForSignup = (user) => Boolean(user?.deletedAt);

const buildReactivatedUserPayload = async ({ req, name, phone, email, countryCode, gender, profileImage, referrer, referrerAgent }) => ({
  name,
  phone,
  countryCode,
  email,
  gender,
  profileImage,
  password: await hashPassword(String(req.body.password || '').trim() || crypto.randomBytes(24).toString('hex')),
  isVerified: true,
  referredBy: referrer?._id || null,
  referredByAgent: referrerAgent?._id || null,
  deletedAt: null,
  deletion_reason: '',
  active: true,
  isActive: true,
  deletionRequest: {
    status: 'none',
    reason: '',
    requestedAt: null,
    reviewedAt: null,
    reviewedBy: null,
    adminNote: '',
  },
});

const createUserSession = (user) => ({
  token: signAccessToken({ sub: String(user._id), role: 'user' }),
  user: toUserPayload(user),
});

const generateUserReferralCode = (user) => {
  const idPart = String(user?._id || '').slice(-6).toUpperCase();
  const phonePart = String(user?.phone || '').slice(-4);
  return `USR${phonePart}${idPart}`.replace(/\W/g, '');
};

const getUserReferralProgramSettings = async () => {
  const setting = await AdminBusinessSetting.findOne({ scope: 'default' }).lean();
  const userReferral = setting?.referral?.user || {};

  return {
    enabled: Boolean(userReferral.enabled),
    type: String(userReferral.type || 'instant_referrer').trim().toLowerCase(),
    amount: Math.max(0, Number(userReferral.amount || 0) || 0),
    rideCount: Math.max(0, Number(userReferral.ride_count || 0) || 0),
  };
};

const findUserByReferralCode = async (referralCode) => {
  const normalizedCode = normalizeReferralCode(referralCode);

  if (!normalizedCode) {
    return null;
  }

  return User.findOne({ referralCode: normalizedCode });
};

// Links an already-registered customer to an agent from a scanned agent QR. The
// link is one-time on purpose: a customer already attributed to an agent must not
// be reassigned by scanning a competitor's code.
export const linkAgentByReferralCode = async (req, res) => {
  const rawValue = toCleanString(req.body?.referralCode || req.body?.qrValue);
  if (!rawValue) {
    throw new ApiError(400, 'Agent code is required');
  }

  // The QR encodes a signup link, so accept either the bare code or the full URL.
  let referralCode = rawValue;
  try {
    const parsed = new URL(rawValue);
    referralCode = parsed.searchParams.get('ref') || rawValue;
  } catch {
    // not a URL, treat the value as the code itself
  }

  const agent = await findAgentByReferralCode(referralCode);
  if (!agent || agent.active === false || String(agent.status || '').toLowerCase() !== 'active') {
    throw new ApiError(404, 'No active agent found for this code');
  }

  const user = await User.findById(req.auth?.sub);
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  if (user.referredByAgent) {
    const isSameAgent = String(user.referredByAgent) === String(agent._id);
    throw new ApiError(409, isSameAgent
      ? 'You are already linked to this agent'
      : 'Your account is already linked to another agent');
  }

  user.referredByAgent = agent._id;
  await user.save();
  await Agent.updateOne({ _id: agent._id }, { $inc: { 'metrics.totalCustomers': 1 } });

  res.json({
    success: true,
    data: {
      agentId: String(agent._id),
      agentName: agent.name || '',
      agentPhone: agent.phone || '',
      referralCode: agent.referralCode || '',
    },
  });
};

const findAgentByReferralCode = async (referralCode) => {
  const normalizedCode = normalizeReferralCode(referralCode);

  if (!normalizedCode) {
    return null;
  }

  return Agent.findOne({ referralCode: normalizedCode });
};

const creditUserWalletByReference = async ({ userId, amount, title, referenceKey }) => {
  const normalizedAmount = Math.max(0, Number(amount || 0) || 0);
  const normalizedReferenceKey = toCleanString(referenceKey);

  if (!userId || normalizedAmount <= 0 || !normalizedReferenceKey) {
    return 'skipped';
  }

  await ensureUserWallet(userId);

  const existingTransaction = await UserWallet.findOne({
    userId,
    'transactions.referenceKey': normalizedReferenceKey,
  })
    .select('_id')
    .lean();

  if (existingTransaction) {
    return 'existing';
  }

  // The wallet keeps only its last 50 transactions, so the ledger row is what
  // guarantees a reward key is paid once.
  const claimed = await claimGatewayPayment({
    provider: 'user_wallet',
    paymentId: `${String(userId)}:${normalizedReferenceKey}`,
    purpose: 'user_wallet_reward',
    ownerType: 'user',
    ownerId: String(userId),
    amount: normalizedAmount,
  });
  if (!claimed) {
    return 'existing';
  }

  await UserWallet.updateOne(
    { userId },
    {
      $inc: { balance: normalizedAmount },
      $push: {
        transactions: {
          $each: [
            {
              kind: 'credit',
              amount: normalizedAmount,
              title: toCleanString(title) || 'Referral Reward',
              referenceKey: normalizedReferenceKey,
            },
          ],
          $slice: -50,
        },
      },
    },
  );

  return 'credited';
};

const processSignupReferralRewards = async ({ user, referrer }) => {
  if (!user?._id || !referrer?._id) {
    return;
  }

  const settings = await getUserReferralProgramSettings();
  if (!settings.enabled || settings.amount <= 0) {
    return;
  }

  const referralType = settings.type;
  const rewardBaseKey = `user-referral:signup:${String(user._id)}`;

  if (referralType === 'instant_referrer' || referralType === 'instant_referrer_new') {
    await creditUserWalletByReference({
      userId: referrer._id,
      amount: settings.amount,
      title: `Referral reward for inviting ${user.phone}`,
      referenceKey: `${rewardBaseKey}:referrer`,
    });
  }

  if (referralType === 'instant_referrer_new') {
    await creditUserWalletByReference({
      userId: user._id,
      amount: settings.amount,
      title: 'Welcome referral reward',
      referenceKey: `${rewardBaseKey}:new-user`,
    });
    user.referralRewardGrantedAt = user.referralRewardGrantedAt || new Date();
    await user.save();
  }
};

const serializeUserNotification = (item = {}) => ({
  id: String(item._id || ''),
  title: String(item.push_title || '').trim(),
  body: String(item.message || '').trim(),
  image: item.image || '',
  sentAt: item.sent_at || item.createdAt || null,
  serviceLocationId: item.service_location_id || null,
});

export const getUserNotifications = async (req, res) => {
  const user = await User.findById(req.auth.sub).lean();

  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  // Users don't typically have a service_location_id in their profile like drivers do in this schema,
  // but if they did, we would use it. For now, we fetch all user-targeted notifications.
  const query = {
    status: 'sent',
    send_to: { $in: ['all', 'users'] },
  };

  const notifications = await Notification.find(query)
    .sort({ sent_at: -1, createdAt: -1 })
    .limit(100)
    .lean();

  res.json({
    success: true,
    data: {
      results: notifications.map(serializeUserNotification),
    },
  });
};

export const deleteUserNotification = async (req, res) => {
  // In a real multi-tenant app, you'd mark it as read/deleted for THIS user in a pivot table.
  // However, the current driver implementation seems to imply a simpler model or global clear for the demo.
  // For consistency with the user's request for "single clear", we'll just return success 
  // as the frontend is already filtering its local state.
  // If we wanted to persist this per user, we'd need a UserNotification model.
  res.json({
    success: true,
    message: 'Notification removed',
  });
};

export const clearAllUserNotifications = async (req, res) => {
  res.json({
    success: true,
    message: 'All notifications cleared',
  });
};

export const signupUser = async (req, res) => {
  const name = toCleanString(req.body.name);
  const phone = normalizePhone(req.body.phone);
  const email = normalizeEmail(req.body.email);
  const countryCode = toCleanString(req.body.countryCode) || '+91';
  const gender = normalizeGender(req.body.gender);
  const profileImage = toCleanString(req.body.profileImage);
  const referralCode = normalizeReferralCode(req.body.referralCode);

  validateName(name);
  validatePhone(phone);
  validateEmail(email);

  const signupSession = await requireVerifiedUserSignupSession(phone);

  const existingUser = await User.findOne({ phone });

  const referrer = referralCode ? await findUserByReferralCode(referralCode) : null;
  const referrerAgent = !referrer && referralCode ? await findAgentByReferralCode(referralCode) : null;

  if (referralCode && !referrer && !referrerAgent) {
    throw new ApiError(400, 'Invalid referral code');
  }

  if (existingUser && !canRestoreUserForSignup(existingUser)) {
    throw new ApiError(409, 'Phone number is already registered');
  }

  const userPayload = await buildReactivatedUserPayload({
    req,
    name,
    phone,
    email,
    countryCode,
    gender,
    profileImage,
    referrer,
    referrerAgent,
  });

  const user = existingUser
    ? await User.findByIdAndUpdate(existingUser._id, { $set: userPayload }, { new: true, runValidators: true })
    : await User.create(userPayload);

  if (!String(user.referralCode || '').trim()) {
    user.referralCode = generateUserReferralCode(user);
    await user.save();
  }

  if (referrer?._id) {
    await User.updateOne({ _id: referrer._id }, { $inc: { referralCount: 1 } });
    await processSignupReferralRewards({ user, referrer });
  }
  if (referrerAgent?._id) {
    await Agent.updateOne({ _id: referrerAgent._id }, { $inc: { 'metrics.totalCustomers': 1 } });
  }

  await consumeUserSignupSession(signupSession);

  res.status(201).json({
    success: true,
    data: createUserSession(user),
  });
};

export const startUserOtpRequest = async (req, res) => {
  const result = await startUserOtp(req.body);
  res.status(201).json({ success: true, data: result });
};

export const verifyUserOtpRequest = async (req, res) => {
  const result = await verifyUserOtp(req.body);
  res.json({ success: true, data: result });
};

export const loginUser = async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const password = String(req.body.password || '');

  validatePhone(phone);

  if (!password) {
    throw new ApiError(400, 'password is required');
  }

  const user = await User.findOne({ phone }).select('+password');

  if (!user || !user.password || !(await comparePassword(password, user.password))) {
    throw new ApiError(401, 'Invalid phone or password');
  }

  ensureUserCanLogin(user);

  res.json({
    success: true,
    data: createUserSession(user),
  });
};

export const verifyUserPhoneForOtpLogin = async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  validatePhone(phone);

  const user = await User.findOne({ phone }).lean();

  if (!user || user.deletedAt) {
    res.json({
      success: true,
      data: {
        exists: false,
        user: null,
      },
    });
    return;
  }

  ensureUserCanLogin(user);

  res.json({
    success: true,
    data: {
      exists: true,
      ...createUserSession(user),
    },
  });
};

export const saveUserFcmToken = async (req, res) => {
  const user = await User.findById(req.auth?.sub);

  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  ensureUserCanLogin(user);

  const saved = assignPushTokenToEntity(user, {
    token: req.body?.token,
    platform: req.body?.platform,
  });

  await user.save();

  res.json({
    success: true,
    data: {
      message: 'FCM token saved successfully',
      platform: saved.platform,
      field: saved.fieldName,
    },
  });
};

export const getCurrentUser = async (req, res) => {
  const user = await User.findById(req.auth?.sub);

  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  if (!String(user.referralCode || '').trim()) {
    user.referralCode = generateUserReferralCode(user);
    await user.save();
  }

  const subscriptionSummary = await getUserSubscriptionSummary(user._id);

  res.json({
    success: true,
    data: {
      user: {
        ...toUserPayload(user, { subscriptionSummary }),
        createdAt: user.createdAt || null,
      },
    },
  });
};

export const uploadUserProfileImage = async (req, res) => {
  const dataUrl = String(req.body?.dataUrl || '');

  if (!dataUrl) {
    throw new ApiError(400, 'dataUrl is required');
  }

  if (dataUrl.length > 12_000_000) {
    throw new ApiError(413, 'Image is too large');
  }

  const uploadResult = await uploadDataUrlToCloudinary({
    dataUrl,
    folder: `${env.cloudinary.folder}/user-profile`,
    publicIdPrefix: 'user-profile',
  });

  res.status(201).json({
    success: true,
    data: {
      secureUrl: uploadResult.secureUrl,
      publicId: uploadResult.publicId,
    },
  });
};

export const updateCurrentUser = async (req, res) => {
  const userId = req.auth?.sub;

  const user = await User.findById(userId);

  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'name')) {
    const name = toCleanString(req.body.name);
    validateName(name);
    user.name = name;
  }

  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'email')) {
    const email = normalizeEmail(req.body.email);
    validateEmail(email);
    user.email = email;
  }

  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'profileImage')) {
    user.profileImage = toCleanString(req.body.profileImage);
  }

  await user.save();

  res.json({
    success: true,
    data: {
      user: toUserPayload(user),
    },
  });
};

export const getAvailableSubscriptionPlans = async (_req, res) => {
  const plans = await listCustomerSubscriptionPlans();

  res.json({
    success: true,
    data: {
      results: plans,
    },
  });
};

export const getMySubscriptions = async (req, res) => {
  const summary = await getUserSubscriptionSummary(req.auth?.sub);

  res.json({
    success: true,
    data: summary,
  });
};

export const buySubscription = async (req, res) => {
  const result = await purchaseUserSubscription({
    userId: req.auth?.sub,
    planId: req.body?.planId,
    paymentSource: 'wallet',
  });

  res.status(201).json({
    success: true,
    data: result,
    message: 'Subscription purchased successfully',
  });
};

export const requestAccountDeletion = async (req, res) => {
  const userId = req.auth?.sub;
  const reason = toCleanString(req.body?.reason);

  if (!reason) {
    throw new ApiError(400, 'Deletion reason is required');
  }

  const user = await User.findById(userId);

  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  if (user.deletedAt || user.isActive === false || user.active === false) {
    throw new ApiError(400, 'Account is already inactive');
  }

  if (user.deletionRequest?.status === 'pending') {
    res.json({
      success: true,
      data: {
        deletionRequestStatus: 'pending',
        requestedAt: user.deletionRequest.requestedAt || null,
      },
      message: 'Deletion request is already pending admin review',
    });
    return;
  }

  user.deletionRequest = {
    status: 'pending',
    reason: reason.slice(0, 300),
    requestedAt: new Date(),
    reviewedAt: null,
    reviewedBy: null,
    adminNote: '',
  };

  await user.save();

  res.status(201).json({
    success: true,
    data: {
      deletionRequestStatus: user.deletionRequest.status,
      requestedAt: user.deletionRequest.requestedAt,
    },
  });
};

export const getUserWallet = async (req, res) => {
  const userId = req.auth?.sub;
  const user = await User.findById(userId).select('_id').lean();

  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  await ensureUserWallet(userId);
  const wallet = await UserWallet.findOne({ userId }).select('balance refundWallet transactions').slice('transactions', -10).lean();
  const transactions = Array.isArray(wallet?.transactions) ? wallet.transactions : [];

  res.json({
    success: true,
    data: buildUserWalletPayload({ ...wallet, transactions }),
  });
};

export const transferUserWallet = async (req, res) => {
  const amount = normalizeMoneyAmount(req.body?.amount);
  const recipientPhone = normalizePhone(req.body?.phone);
  validatePhone(recipientPhone);

  const senderId = req.auth?.sub;

  const sender = await User.findById(senderId).select({ phone: 1 }).lean();
  if (!sender) {
    throw new ApiError(404, 'User not found');
  }

  if (sender.phone === recipientPhone) {
    throw new ApiError(400, 'Cannot transfer to same phone number');
  }

  const recipient = await User.findOne({ phone: recipientPhone }).select({ _id: 1 }).lean();
  if (!recipient) {
    throw new ApiError(404, 'Recipient not found');
  }

  await ensureUserWallet(senderId);
  await ensureUserWallet(recipient._id);

  const transferId = crypto.randomUUID();

  const debitTx = {
    kind: 'debit',
    amount,
    title: 'Wallet Transfer',
    counterpartyPhone: recipientPhone,
    provider: 'internal',
    providerPaymentId: transferId,
  };

  const creditTx = {
    kind: 'credit',
    amount,
    title: 'Wallet Received',
    counterpartyPhone: sender.phone || '',
    provider: 'internal',
    providerPaymentId: transferId,
  };

  const senderUpdate = await UserWallet.updateOne(
    { userId: senderId, balance: { $gte: amount } },
    { $inc: { balance: -amount }, $push: { transactions: { $each: [debitTx], $slice: -50 } } },
  );

  if (!senderUpdate?.modifiedCount) {
    throw new ApiError(400, 'Insufficient wallet balance');
  }

  const recipientUpdate = await UserWallet.updateOne(
    { userId: recipient._id },
    { $inc: { balance: amount }, $push: { transactions: { $each: [creditTx], $slice: -50 } } },
  );

  if (!recipientUpdate?.modifiedCount) {
    await UserWallet.updateOne(
      { userId: senderId },
      { $inc: { balance: amount }, $pull: { transactions: { providerPaymentId: transferId } } },
    );
    throw new ApiError(500, 'Transfer failed');
  }

  const wallet = await UserWallet.findOne({ userId: senderId }).select('balance refundWallet transactions').slice('transactions', -10).lean();

  const transactions = Array.isArray(wallet?.transactions) ? wallet.transactions : [];

  res.status(201).json({
    success: true,
    data: buildUserWalletPayload({ ...wallet, transactions }),
  });
};

export const transferUserWalletToDriver = async (req, res) => {
  const amount = normalizeMoneyAmount(req.body?.amount);
  const driverPhone = normalizePhone(req.body?.phone);
  validatePhone(driverPhone);

  const senderId = req.auth?.sub;
  const sender = await User.findById(senderId).select({ phone: 1, firstName: 1, lastName: 1, name: 1 }).lean();

  if (!sender) {
    throw new ApiError(404, 'User not found');
  }

  if (sender.phone === driverPhone) {
    throw new ApiError(400, 'Cannot transfer to same phone number');
  }

  const recipientDriver = await Driver.findOne({ phone: driverPhone })
    .select({ _id: 1, phone: 1, firstName: 1, lastName: 1, name: 1 })
    .lean();

  if (!recipientDriver) {
    throw new ApiError(404, 'Driver not found');
  }

  await ensureUserWallet(senderId);
  const transferId = crypto.randomUUID();
  const senderDisplayName = String(
    sender.name || [sender.firstName, sender.lastName].filter(Boolean).join(' ') || 'Rider',
  ).trim();
  const driverDisplayName = String(
    recipientDriver.name || [recipientDriver.firstName, recipientDriver.lastName].filter(Boolean).join(' ') || 'Driver',
  ).trim();

  const session = await mongoose.startSession();

  try {
    session.startTransaction();

    const senderWallet = await UserWallet.findOne({ userId: senderId }).session(session);
    if (!senderWallet) {
      throw new ApiError(404, 'User wallet not found');
    }

    if (Number(senderWallet.balance || 0) < amount) {
      throw new ApiError(400, 'Insufficient wallet balance');
    }

    senderWallet.balance = Math.round((Number(senderWallet.balance || 0) - amount) * 100) / 100;
    senderWallet.transactions.push({
      kind: 'debit',
      amount,
      title: `Sent to driver ${driverDisplayName}`,
      counterpartyPhone: driverPhone,
      provider: 'internal_driver_wallet_transfer',
      providerPaymentId: transferId,
    });
    senderWallet.transactions = senderWallet.transactions.slice(-50);
    await senderWallet.save({ session });

    const walletUpdate = await applyDriverWalletAdjustment({
      driverId: recipientDriver._id,
      amount,
      type: 'adjustment',
      description: `Received from rider wallet (${senderDisplayName})`,
      metadata: {
        source: 'user_wallet_transfer',
        transferId,
        senderUserId: senderId,
        senderPhone: sender.phone || '',
        senderName: senderDisplayName,
      },
      session,
    });

    await session.commitTransaction();

    emitToDriver(recipientDriver._id, 'driver:wallet:updated', {
      wallet: walletUpdate.wallet,
      transaction: walletUpdate.transaction,
      notification: {
        title: 'Wallet credited',
        body: `Rs ${amount.toFixed(2)} received from rider wallet`,
      },
    });

    sendPushNotificationToEntities({
      driverIds: [recipientDriver._id],
      title: 'Wallet credited',
      body: `Rs ${amount.toFixed(2)} received from rider wallet`,
      data: {
        type: 'driver_wallet_credit',
        amount: String(amount),
        transferId,
      },
    }).catch(() => {});

    const refreshedWallet = await UserWallet.findOne({ userId: senderId })
      .select('balance refundWallet transactions')
      .slice('transactions', -10)
      .lean();

    res.status(201).json({
      success: true,
      data: {
        ...buildUserWalletPayload(refreshedWallet),
        transfer: {
          id: transferId,
          amount,
          driverPhone,
          driverName: driverDisplayName,
        },
      },
    });
  } catch (error) {
    await session.abortTransaction();
    throw error;
  } finally {
    session.endSession();
  }
};

export const createRazorpayWalletTopupOrder = async (req, res) => {
  const amount = normalizeMoneyAmount(req.body?.amount);
  const { keyId, keySecret } = await resolveRazorpayCredentials();

  const amountPaise = Math.round(amount * 100);
  const userId = String(req.auth?.sub || '');
  const compactUserId = userId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'usr';
  const receipt = `uwal_${compactUserId}_${Date.now().toString(36)}`;

  const order = await razorpayRequest({
    method: 'POST',
    path: '/orders',
    body: {
      amount: amountPaise,
      currency: 'INR',
      receipt,
      notes: { userId },
    },
    keyId,
    keySecret,
  });

  res.status(201).json({
    success: true,
    data: {
      keyId,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency || 'INR',
    },
  });
};

export const createRentalAdvancePaymentOrder = async (req, res) => {
  const amount = normalizeMoneyAmount(req.body?.amount);
  const vehicleId = String(req.body?.vehicleId || '').trim();
  const vehicleName = String(req.body?.vehicleName || 'Rental booking').trim();
  const pickup = String(req.body?.pickup || '').trim();
  const returnTime = String(req.body?.returnTime || '').trim();
  const { keyId, keySecret } = await resolveRazorpayCredentials();

  const amountPaise = Math.round(amount * 100);
  const userId = String(req.auth?.sub || '');
  const compactUserId = userId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'guest';
  const receipt = `rentadv_${compactUserId}_${Date.now().toString(36)}`;

  const order = await razorpayRequest({
    method: 'POST',
    path: '/orders',
    body: {
      amount: amountPaise,
      currency: 'INR',
      receipt,
      notes: {
        userId,
        vehicleId,
        vehicleName,
        pickup,
        returnTime,
        purpose: 'rental_advance_payment',
      },
    },
    keyId,
    keySecret,
  });

  res.status(201).json({
    success: true,
    data: {
      keyId,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency || 'INR',
      bookingReference: `RNT-${Date.now().toString(36).slice(-6).toUpperCase()}`,
    },
  });
};

export const createPhonePeRentalAdvancePaymentOrder = async (req, res) => {
  const amount = normalizeMoneyAmount(req.body?.amount);
  const vehicleId = String(req.body?.vehicleId || '').trim();
  const vehicleName = String(req.body?.vehicleName || 'Rental booking').trim();
  const pickup = String(req.body?.pickup || '').trim();
  const returnTime = String(req.body?.returnTime || '').trim();
  const bookingReference =
    toCleanString(req.body?.bookingReference) || `RNT-${Date.now().toString(36).slice(-6).toUpperCase()}`;
  const { clientId, clientSecret, clientVersion, environment } = await resolvePhonePeCredentials();
  const userId = String(req.auth?.sub || '');
  const compactUserId = userId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'usr';
  const merchantTransactionId = `URNT${Date.now()}${compactUserId}`.slice(0, 34);
  const frontendBaseUrl = getFrontendBaseUrl(req);
  const redirectUrl = `${frontendBaseUrl}/phonepe/status?flow=user-rental&phonepe_txn=${encodeURIComponent(merchantTransactionId)}`;
  const user = userId ? await User.findById(userId).select('phone').lean() : null;
  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-rental',
    stage: 'create-order-start',
    merchantTransactionId,
    bookingReference,
    amountRupees: amount,
    request: buildPaymentRequestContext(req),
    metadata: {
      vehicleId,
      vehicleName,
      pickup,
      returnTime,
      redirectUrl: summarizeCheckoutUrl(redirectUrl),
    },
  });
  const payload = await phonePeRequest({
    method: 'POST',
    path: '/checkout/v2/pay',
    body: {
      merchantOrderId: merchantTransactionId,
      amount: Math.round(amount * 100),
      expireAfter: 1200,
      paymentFlow: {
        type: 'PG_CHECKOUT',
        merchantUrls: {
          redirectUrl,
        },
        message: 'Rental advance payment',
      },
      metaInfo: {
        udf1: vehicleId || 'rental',
        udf2: vehicleName.slice(0, 120) || 'Rental booking',
        udf3: bookingReference,
      },
      prefillUserLoginDetails: normalizePhone(user?.phone || '')
        ? { phoneNumber: normalizePhone(user?.phone || '') }
        : undefined,
    },
    clientId,
    clientSecret,
    clientVersion,
    environment,
  });

  const checkoutUrl = payload?.redirectUrl || '';
  if (!checkoutUrl) {
    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user-rental',
      stage: 'create-order-missing-checkout-url',
      level: 'error',
      merchantTransactionId,
      bookingReference,
      response: summarizePhonePePayload(payload || {}),
    });
    throw new ApiError(502, 'PhonePe payment URL was not returned');
  }

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-rental',
    stage: 'create-order-success',
    merchantTransactionId,
    bookingReference,
    amountPaise: Math.round(amount * 100),
    checkoutUrl: summarizeCheckoutUrl(checkoutUrl),
    response: summarizePhonePePayload(payload || {}),
  });

  res.status(201).json({
    success: true,
    data: {
      gateway: 'phonepe',
      merchantTransactionId,
      bookingReference,
      amount: Math.round(amount * 100),
      currency: 'INR',
      checkoutUrl,
      metadata: {
        vehicleId,
        vehicleName,
        pickup,
        returnTime,
      },
    },
  });
};

export const createPhonePeWalletTopupOrder = async (req, res) => {
  const amount = normalizeMoneyAmount(req.body?.amount);
  const { clientId, clientSecret, clientVersion, environment } = await resolvePhonePeCredentials();
  const userId = String(req.auth?.sub || '');
  const compactUserId = userId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'usr';
  const merchantTransactionId = `UWAL${Date.now()}${compactUserId}`.slice(0, 34);
  const frontendBaseUrl = getFrontendBaseUrl(req);
  const redirectUrl = `${frontendBaseUrl}/phonepe/status?flow=user-wallet&phonepe_txn=${encodeURIComponent(merchantTransactionId)}`;
  const user = userId ? await User.findById(userId).select('phone').lean() : null;
  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-wallet',
    stage: 'create-order-start',
    merchantTransactionId,
    amountRupees: amount,
    request: buildPaymentRequestContext(req),
    metadata: {
      redirectUrl: summarizeCheckoutUrl(redirectUrl),
    },
  });
  const payload = await phonePeRequest({
    method: 'POST',
    path: '/checkout/v2/pay',
    body: {
      merchantOrderId: merchantTransactionId,
      amount: Math.round(amount * 100),
      expireAfter: 1200,
      paymentFlow: {
        type: 'PG_CHECKOUT',
        merchantUrls: {
          redirectUrl,
        },
        message: 'Wallet top-up',
      },
      prefillUserLoginDetails: normalizePhone(user?.phone || '')
        ? { phoneNumber: normalizePhone(user?.phone || '') }
        : undefined,
    },
    clientId,
    clientSecret,
    clientVersion,
    environment,
  });

  const checkoutUrl = payload?.redirectUrl || '';
  if (!checkoutUrl) {
    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user-wallet',
      stage: 'create-order-missing-checkout-url',
      level: 'error',
      merchantTransactionId,
      response: summarizePhonePePayload(payload || {}),
    });
    throw new ApiError(502, 'PhonePe payment URL was not returned');
  }

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-wallet',
    stage: 'create-order-success',
    merchantTransactionId,
    amountPaise: Math.round(amount * 100),
    checkoutUrl: summarizeCheckoutUrl(checkoutUrl),
    response: summarizePhonePePayload(payload || {}),
  });

  res.status(201).json({
    success: true,
    data: {
      gateway: 'phonepe',
      merchantTransactionId,
      amount: Math.round(amount * 100),
      currency: 'INR',
      checkoutUrl,
      method: payload?.data?.instrumentResponse?.redirectInfo?.method || 'GET',
    },
  });
};

export const payRentalAdvanceWithWallet = async (req, res) => {
  const amount = normalizeMoneyAmount(req.body?.amount);
  const bookingReference =
    toCleanString(req.body?.bookingReference) || `RNT-${Date.now().toString(36).slice(-6).toUpperCase()}`;
  const userId = req.auth?.sub;

  const vehicle = await loadBookableRentalVehicle(req.body?.vehicleId);
  const expectedAdvance = resolveRentalAdvanceAmount(vehicle);
  if (expectedAdvance <= 0) {
    throw new ApiError(400, 'This rental vehicle does not take an advance payment');
  }
  if (Math.abs(amount - expectedAdvance) > 0.001) {
    throw new ApiError(400, `Advance payment for this vehicle is Rs ${expectedAdvance}`);
  }

  await ensureUserWallet(userId);

  const referenceKey = `rental_advance_${bookingReference}`;
  // One atomic update: the balance check, the debit and the duplicate guard cannot
  // interleave with another request the way a read-modify-save could.
  const wallet = await UserWallet.findOneAndUpdate(
    {
      userId,
      balance: { $gte: amount },
      'transactions.referenceKey': { $ne: referenceKey },
    },
    {
      $inc: { balance: -amount },
      $push: {
        transactions: {
          $each: [{
            kind: 'debit',
            amount,
            title: 'Rental Advance Payment',
            provider: 'wallet',
            providerPaymentId: bookingReference,
            referenceKey,
          }],
          $slice: -50,
        },
      },
    },
    { returnDocument: 'after' },
  ).lean();

  const resolvedWallet = wallet || await UserWallet.findOne({
    userId,
    'transactions.referenceKey': referenceKey,
  }).lean();

  if (!resolvedWallet) {
    throw new ApiError(400, 'Insufficient wallet balance');
  }

  res.status(201).json({
    success: true,
    data: {
      provider: 'wallet',
      status: 'paid',
      amount,
      currency: 'INR',
      orderId: '',
      paymentId: bookingReference,
      signature: '',
      referenceKey,
      bookingReference,
      balance: Number(resolvedWallet.balance || 0),
    },
    message: 'Rental advance payment collected from wallet successfully',
  });
};

export const verifyRazorpayWalletTopup = async (req, res) => {
  const orderId = String(req.body?.razorpay_order_id || '');
  const paymentId = String(req.body?.razorpay_payment_id || '');
  const signature = String(req.body?.razorpay_signature || '');

  if (!orderId || !paymentId || !signature) {
    throw new ApiError(400, 'Payment verification fields are required');
  }

  const { keyId, keySecret } = await resolveRazorpayCredentials();

  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  if (expectedSignature !== signature) {
    throw new ApiError(400, 'Invalid payment signature');
  }

  const order = await razorpayRequest({
    method: 'GET',
    path: `/orders/${encodeURIComponent(orderId)}`,
    keyId,
    keySecret,
  });

  const amountPaise = Number(order?.amount);
  if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
    throw new ApiError(400, 'Invalid order amount');
  }

  const amount = Math.round(amountPaise) / 100;
  const userId = req.auth?.sub;

  if (String(order?.notes?.userId || '') !== String(userId)) {
    throw new ApiError(403, 'This payment was not made for your wallet');
  }

  await ensureUserWallet(userId);

  // Payments credited before the capture ledger existed are only recorded here.
  const alreadyCredited = await UserWallet.findOne({
    userId,
    'transactions.providerPaymentId': paymentId,
  })
    .select('_id')
    .lean();

  if (!alreadyCredited) {
    await applyGatewayPaymentOnce(
      {
        provider: 'razorpay',
        paymentId,
        orderId,
        purpose: 'user_wallet_topup',
        ownerType: 'user',
        ownerId: userId,
        amount,
      },
      () => UserWallet.updateOne(
        { userId },
        {
          $inc: { balance: amount },
          $push: {
            transactions: {
              $each: [{
                kind: 'credit',
                amount,
                title: 'Wallet Refilled',
                provider: 'razorpay',
                providerOrderId: orderId,
                providerPaymentId: paymentId,
              }],
              $slice: -50,
            },
          },
        },
      ),
    );
  }

  const wallet = await UserWallet.findOne({ userId }).select('balance refundWallet transactions').slice('transactions', -10).lean();
  if (!wallet) {
    throw new ApiError(404, 'User not found');
  }

  res.status(201).json({
    success: true,
    data: buildUserWalletPayload(wallet),
  });
};

export const verifyPhonePeWalletTopup = async (req, res) => {
  const merchantTransactionId = toCleanString(
    req.params?.merchantTransactionId || req.query?.merchantTransactionId || req.query?.transactionId,
  );

  if (!merchantTransactionId) {
    throw new ApiError(400, 'merchantTransactionId is required');
  }

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-wallet',
    stage: 'verify-start',
    merchantTransactionId,
    request: buildPaymentRequestContext(req),
  });

  const { clientId, clientSecret, clientVersion, environment } = await resolvePhonePeCredentials();
  const payload = await phonePeRequest({
    method: 'GET',
    path: `/checkout/v2/order/${encodeURIComponent(merchantTransactionId)}/status?details=false`,
    clientId,
    clientSecret,
    clientVersion,
    environment,
  });

  const paymentDetails = Array.isArray(payload?.paymentDetails) ? payload.paymentDetails : [];
  const latestPayment = paymentDetails[0] || {};
  const paymentState = String(payload?.state || latestPayment?.state || '').trim().toUpperCase();
  const paymentId = toCleanString(latestPayment?.transactionId || latestPayment?.paymentTransactionId || merchantTransactionId);
  const amount = Math.round(Number(payload?.amount || latestPayment?.amount || 0)) / 100;
  const userId = req.auth?.sub;

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-wallet',
    stage: 'verify-response',
    merchantTransactionId,
    userId,
    paymentState,
    paymentId,
    amountRupees: amount,
    response: summarizePhonePePayload(payload || {}),
  });

  if (paymentState === 'COMPLETED') {
    // Wallet order ids are minted as UWAL<timestamp><last 8 of the user id>; an id
    // minted for another user (or another purpose) must not credit this wallet.
    const compactUserId = String(userId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8);
    if (!merchantTransactionId.startsWith('UWAL') || !compactUserId || !merchantTransactionId.endsWith(compactUserId)) {
      throw new ApiError(403, 'This payment was not made for your wallet');
    }

    await ensureUserWallet(userId);

    // Payments credited before the capture ledger existed are only recorded here.
    const alreadyCredited = await UserWallet.findOne({
      userId,
      $or: [
        { 'transactions.providerPaymentId': paymentId },
        { 'transactions.providerOrderId': merchantTransactionId },
      ],
    })
      .select('_id')
      .lean();

    if (!alreadyCredited) {
      await applyGatewayPaymentOnce(
        {
          provider: 'phonepe',
          paymentId: merchantTransactionId,
          orderId: merchantTransactionId,
          purpose: 'user_wallet_topup',
          ownerType: 'user',
          ownerId: userId,
          amount,
        },
        () => UserWallet.updateOne(
          { userId },
          {
            $inc: { balance: amount },
            $push: {
              transactions: {
                $each: [{
                  kind: 'credit',
                  amount,
                  title: 'Wallet Refilled',
                  provider: 'phonepe',
                  providerOrderId: merchantTransactionId,
                  providerPaymentId: paymentId,
                }],
                $slice: -50,
              },
            },
          },
        ),
      );
    }

    const wallet = await UserWallet.findOne({ userId })
      .select('balance refundWallet transactions')
      .slice('transactions', -10)
      .lean();

    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user-wallet',
      stage: 'verify-paid',
      merchantTransactionId,
      userId,
      paymentId,
      amountRupees: amount,
      alreadyCredited: Boolean(alreadyCredited),
      walletBalance: Number(wallet?.balance || 0),
    });

    res.json({
      success: true,
      data: {
        status: 'paid',
        gateway: 'phonepe',
        merchantTransactionId,
        transactionId: paymentId,
        wallet: buildUserWalletPayload(wallet),
      },
    });
    return;
  }

  if (paymentState === 'PENDING') {
    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user-wallet',
      stage: 'verify-pending',
      merchantTransactionId,
      userId,
      paymentId,
      amountRupees: amount,
    });
    res.json({
      success: true,
      data: {
        status: 'pending',
        gateway: 'phonepe',
        merchantTransactionId,
        transactionId: paymentId,
      },
      message: payload?.message || 'PhonePe payment is still pending',
    });
    return;
  }

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-wallet',
    stage: 'verify-failed',
    level: 'warn',
    merchantTransactionId,
    userId,
    paymentId,
    paymentState,
    amountRupees: amount,
    code: payload?.code || latestPayment?.responseCode || '',
    providerMessage:
      payload?.message ||
      latestPayment?.responseCodeDescription ||
      latestPayment?.detailedErrorCode ||
      '',
    response: summarizePhonePePayload(payload || {}),
  });
  const providerCode = payload?.code || latestPayment?.responseCode || '';
  const providerMessage =
    payload?.message ||
    latestPayment?.responseCodeDescription ||
    latestPayment?.detailedErrorCode ||
    'PhonePe payment was not completed';
  res.json({
    success: true,
    data: {
      status: 'failed',
      gateway: 'phonepe',
      merchantTransactionId,
      transactionId: paymentId,
      code: providerCode,
      state: paymentState,
      providerMessage,
    },
    message: providerMessage,
  });
};

export const verifyRentalAdvancePayment = async (req, res) => {
  const orderId = String(req.body?.razorpay_order_id || '').trim();
  const paymentId = String(req.body?.razorpay_payment_id || '').trim();
  const signature = String(req.body?.razorpay_signature || '').trim();

  if (!orderId || !paymentId || !signature) {
    throw new ApiError(400, 'Payment verification fields are required');
  }

  const { keyId, keySecret } = await resolveRazorpayCredentials();

  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  if (expectedSignature !== signature) {
    throw new ApiError(400, 'Invalid payment signature');
  }

  const order = await razorpayRequest({
    method: 'GET',
    path: `/orders/${encodeURIComponent(orderId)}`,
    keyId,
    keySecret,
  });

  const amountPaise = Number(order?.amount);
  if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
    throw new ApiError(400, 'Invalid order amount');
  }

  res.status(201).json({
    success: true,
    data: {
      provider: 'razorpay',
      status: 'paid',
      amount: Math.round(amountPaise) / 100,
      currency: order.currency || 'INR',
      orderId,
      paymentId,
      signature,
      notes: order?.notes || {},
    },
    message: 'Rental advance payment verified successfully',
  });
};

export const verifyPhonePeRentalAdvancePayment = async (req, res) => {
  const merchantTransactionId = toCleanString(
    req.params?.merchantTransactionId || req.query?.merchantTransactionId || req.query?.transactionId,
  );

  if (!merchantTransactionId) {
    throw new ApiError(400, 'merchantTransactionId is required');
  }

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-rental',
    stage: 'verify-start',
    merchantTransactionId,
    request: buildPaymentRequestContext(req),
  });

  const { clientId, clientSecret, clientVersion, environment } = await resolvePhonePeCredentials();
  const payload = await phonePeRequest({
    method: 'GET',
    path: `/checkout/v2/order/${encodeURIComponent(merchantTransactionId)}/status?details=false`,
    clientId,
    clientSecret,
    clientVersion,
    environment,
  });

  const paymentDetails = Array.isArray(payload?.paymentDetails) ? payload.paymentDetails : [];
  const latestPayment = paymentDetails[0] || {};
  const paymentState = String(payload?.state || latestPayment?.state || '').trim().toUpperCase();
  const paymentId = toCleanString(latestPayment?.transactionId || latestPayment?.paymentTransactionId || merchantTransactionId);
  const amount = Math.round(Number(payload?.amount || latestPayment?.amount || 0)) / 100;
  const bookingReference = toCleanString(payload?.metaInfo?.udf3 || latestPayment?.metaInfo?.udf3);

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-rental',
    stage: 'verify-response',
    merchantTransactionId,
    bookingReference,
    paymentState,
    paymentId,
    amountRupees: amount,
    response: summarizePhonePePayload(payload || {}),
  });

  if (paymentState === 'COMPLETED') {
    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user-rental',
      stage: 'verify-paid',
      merchantTransactionId,
      bookingReference,
      paymentId,
      amountRupees: amount,
    });
    res.json({
      success: true,
      data: {
        provider: 'phonepe',
        gateway: 'phonepe',
        status: 'paid',
        amount,
        currency: payload?.currency || 'INR',
        merchantTransactionId,
        transactionId: paymentId,
        bookingReference,
      },
      message: 'Rental advance payment verified successfully',
    });
    return;
  }

  if (paymentState === 'PENDING') {
    logPaymentDiagnostic({
      provider: 'phonepe',
      scope: 'user-rental',
      stage: 'verify-pending',
      merchantTransactionId,
      bookingReference,
      paymentId,
      amountRupees: amount,
    });
    res.json({
      success: true,
      data: {
        provider: 'phonepe',
        gateway: 'phonepe',
        status: 'pending',
        merchantTransactionId,
        transactionId: paymentId,
        bookingReference,
      },
      message: payload?.message || 'PhonePe payment is still pending',
    });
    return;
  }

  logPaymentDiagnostic({
    provider: 'phonepe',
    scope: 'user-rental',
    stage: 'verify-failed',
    level: 'warn',
    merchantTransactionId,
    bookingReference,
    paymentId,
    paymentState,
    amountRupees: amount,
    code: payload?.code || latestPayment?.responseCode || '',
    providerMessage:
      payload?.message ||
      latestPayment?.responseCodeDescription ||
      latestPayment?.detailedErrorCode ||
      '',
    response: summarizePhonePePayload(payload || {}),
  });
  const rentalProviderCode = payload?.code || latestPayment?.responseCode || '';
  const rentalProviderMessage =
    payload?.message ||
    latestPayment?.responseCodeDescription ||
    latestPayment?.detailedErrorCode ||
    'PhonePe payment was not completed';
  res.json({
    success: true,
    data: {
      provider: 'phonepe',
      gateway: 'phonepe',
      status: 'failed',
      merchantTransactionId,
      transactionId: paymentId,
      bookingReference,
      code: rentalProviderCode,
      state: paymentState,
      providerMessage: rentalProviderMessage,
    },
    message: rentalProviderMessage,
  });
};

export const searchBuses = async (req, res) => {
  await ensureBusServiceEnabled();
  await cleanupExpiredBusSeatHolds();

  const fromCity = toCleanString(req.query?.fromCity);
  const toCity = toCleanString(req.query?.toCity);
  const travelDate = normalizeBusTravelDate(req.query?.date || req.query?.travelDate);

  if (!fromCity || !toCity) {
    throw new ApiError(400, 'fromCity and toCity are required');
  }

  const items = await BusService.find({ status: 'active' }).lean();

  if (items.length === 0) {
    return res.status(200).json({
      success: true,
      data: {
        travelDate,
        results: [],
        reason: 'no_route',
      },
    });
  }

  const matchingServices = [];

  for (const busService of items) {
    const mainMatch = matchBusRouteSegment(busService.route, fromCity, toCity);
    if (mainMatch.matched) {
      matchingServices.push({
        busService,
        isReturnRoute: false,
        activeRoute: busService.route,
        match: mainMatch,
      });
    }

    if (busService.returnRouteEnabled && busService.returnRoute) {
      const returnMatch = matchBusRouteSegment(busService.returnRoute, fromCity, toCity);
      if (returnMatch.matched) {
        matchingServices.push({
          busService,
          isReturnRoute: true,
          activeRoute: busService.returnRoute,
          match: returnMatch,
        });
      }
    }
  }

  if (matchingServices.length === 0) {
    return res.status(200).json({
      success: true,
      data: {
        travelDate,
        results: [],
        reason: 'no_route',
      },
    });
  }

  const busIds = [...new Set(matchingServices.map((entry) => entry.busService._id))];
  const holds = await BusSeatHold.find({
    busServiceId: { $in: busIds },
    travelDate,
    status: { $in: ['held', 'booked'] },
  })
    .select('busServiceId scheduleId seatId fromStopIndex toStopIndex')
    .lean();

  const holdsByServiceAndSchedule = new Map();
  holds.forEach((hold) => {
    const key = `${String(hold.busServiceId)}:${String(hold.scheduleId)}`;
    if (!holdsByServiceAndSchedule.has(key)) {
      holdsByServiceAndSchedule.set(key, []);
    }
    holdsByServiceAndSchedule.get(key).push(hold);
  });

  const results = matchingServices.flatMap(({ busService, isReturnRoute, activeRoute, match }) => {
    const schedules = Array.isArray(busService.schedules) ? busService.schedules : [];
    const allSeats = flattenBusBlueprintSeats(busService.blueprint).filter(
      (seat) => String(seat.status || 'available') !== 'blocked',
    );

    const fromIdx = match.fromStopIndex;
    const toIdx = match.toStopIndex;

    const departureTime = match.pickupStop?.departureTime || match.pickupStop?.arrivalTime || '';
    const arrivalTime = match.dropStop?.arrivalTime || match.dropStop?.departureTime || '';

    let durationHours = activeRoute?.durationHours || '';
    if (departureTime && arrivalTime) {
      const [dh, dm] = departureTime.split(':').map(Number);
      const [ah, am] = arrivalTime.split(':').map(Number);
      if (!Number.isNaN(dh) && !Number.isNaN(ah)) {
        let diffMinutes = ah * 60 + am - (dh * 60 + dm);
        const dayOffsetDiff = (match.dropStop?.dayOffset || 0) - (match.pickupStop?.dayOffset || 0);
        diffMinutes += dayOffsetDiff * 24 * 60;
        if (diffMinutes > 0) {
          const hours = Math.floor(diffMinutes / 60);
          const mins = diffMinutes % 60;
          durationHours = mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
        }
      }
    }

    const stageFare = resolveBusSegmentFare(busService, activeRoute, fromIdx, toIdx);

    return schedules
      .filter((schedule) => isScheduleAvailableOnDate(schedule, travelDate))
      .map((schedule) => {
        const scheduleHolds =
          holdsByServiceAndSchedule.get(`${String(busService._id)}:${String(schedule.id)}`) || [];

        const conflictingSeatIds = new Set(
          scheduleHolds
            .filter((h) => doBusSegmentsOverlap(fromIdx, toIdx, h.fromStopIndex, h.toStopIndex))
            .map((h) => String(h.seatId)),
        );

        const availableSeatsCount = allSeats.filter((s) => !conflictingSeatIds.has(String(s.id))).length;

        const result = serializeBusSearchResult({
          busService,
          schedule,
          travelDate,
          fromCity,
          toCity,
          fromStopIndex: fromIdx,
          toStopIndex: toIdx,
          departureTime: departureTime || schedule.departureTime,
          arrivalTime: arrivalTime || schedule.arrivalTime,
          durationHours,
          stagePrice: stageFare,
          pickupStop: match.pickupStop,
          dropStop: match.dropStop,
          allStops: match.allStops,
          isReturnRoute,
          availableSeats: availableSeatsCount,
        });

        // For display in the results list only; pickupStop/dropStop above feed the booking
        // snapshot and are left as they were.
        const toPoint = (stop) => (stop ? { city: stop.city || '', pointName: stop.pointName || '' } : null);
        return {
          ...result,
          boardingPoint: toPoint(match.fromStop),
          droppingPoint: toPoint(match.toStop),
        };
      });
  });

  // The route exists, but no operator runs a schedule on the chosen day.
  res.status(200).json({
    success: true,
    data: {
      travelDate,
      results,
      reason: results.length ? null : 'no_schedule_on_date',
    },
  });
};

export const getBusRouteSuggestions = async (_req, res) => {
  await ensureBusServiceEnabled();

  const items = await BusService.find({ status: 'active' })
    .sort({ createdAt: -1 })
    .lean();

  const seenRoutes = new Set();
  const results = [];

  items.forEach((busService) => {
    const routesToProcess = [busService.route];
    if (busService.returnRouteEnabled && busService.returnRoute) {
      routesToProcess.push(busService.returnRoute);
    }

    routesToProcess.forEach((rt) => {
      const allStops = getBusRouteAllStops(rt);
      if (allStops.length >= 2) {
        for (let i = 0; i < allStops.length; i += 1) {
          for (let j = i + 1; j < allStops.length; j += 1) {
            const fromCity = allStops[i].city;
            const toCity = allStops[j].city;
            if (fromCity && toCity) {
              const key = `${normalizeBusCity(fromCity)}::${normalizeBusCity(toCity)}`;
              if (!seenRoutes.has(key)) {
                seenRoutes.add(key);
                results.push({
                  id: `${String(busService._id)}:${i}:${j}`,
                  fromCity,
                  toCity,
                  routeName: rt.routeName || `${fromCity} to ${toCity}`,
                  duration: rt.durationHours || '',
                  startingPrice: resolveBusSegmentFare(busService, rt, i, j),
                  variantPricing: busService.variantPricing || null,
                  operator: busService.operatorName || '',
                });
              }
            }
          }
        }
      }
    });
  });

  res.status(200).json({
    success: true,
    data: {
      results,
    },
  });
};

export const getBusSeatLayout = async (req, res) => {
  await ensureBusServiceEnabled();
  await cleanupExpiredBusSeatHolds();

  const busServiceId = String(req.params?.id || '');
  const scheduleId = toCleanString(req.query?.scheduleId);
  const travelDate = normalizeBusTravelDate(req.query?.date || req.query?.travelDate);
  const requestedFromCity = toCleanString(req.query?.fromCity);
  const requestedToCity = toCleanString(req.query?.toCity);
  const fromStopIndex = Number.isFinite(Number(req.query?.fromStopIndex))
    ? Number(req.query.fromStopIndex)
    : 0;
  const toStopIndex = Number.isFinite(Number(req.query?.toStopIndex))
    ? Number(req.query.toStopIndex)
    : 1;

  if (!scheduleId) {
    throw new ApiError(400, 'scheduleId is required');
  }

  const busService = await BusService.findById(busServiceId).lean();
  if (!busService || String(busService.status || '') !== 'active') {
    throw new ApiError(404, 'Bus service not found');
  }

  const schedule = findBusSchedule(busService, scheduleId);
  if (!isScheduleAvailableOnDate(schedule, travelDate)) {
    throw new ApiError(404, 'Bus schedule not found for the selected date');
  }

  let activeRoute = busService.route;
  let isReturnRoute = false;
  if (busService.returnRouteEnabled && requestedFromCity && requestedToCity) {
    const returnMatch = matchBusRouteSegment(busService.returnRoute, requestedFromCity, requestedToCity);
    if (returnMatch.matched) {
      activeRoute = busService.returnRoute;
      isReturnRoute = true;
    }
  }

  const holds = await BusSeatHold.find({
    busServiceId,
    scheduleId,
    travelDate,
    status: { $in: ['held', 'booked'] },
  })
    .select('seatId fromStopIndex toStopIndex')
    .lean();

  const conflictingSeatIds = new Set(
    holds
      .filter((h) => doBusSegmentsOverlap(fromStopIndex, toStopIndex, h.fromStopIndex, h.toStopIndex))
      .map((item) => String(item.seatId)),
  );

  const normalizeDeck = (deckRows = []) =>
    deckRows.map((row) =>
      (Array.isArray(row) ? row : []).map((cell) => {
        if (!cell || cell.kind !== 'seat') {
          return cell;
        }

        const seatId = String(cell.id || '');
        const isBlocked = String(cell.status || 'available') === 'blocked';
        const isReserved = conflictingSeatIds.has(seatId);

        return {
          ...cell,
          status: isBlocked || isReserved ? 'booked' : 'available',
        };
      }),
    );

  const blueprint = {
    templateKey: busService.blueprint?.templateKey || 'seater_2_2',
    layoutConfig: busService.blueprint?.layoutConfig || {},
    lowerDeck: normalizeDeck(busService.blueprint?.lowerDeck || []),
    upperDeck: normalizeDeck(busService.blueprint?.upperDeck || []),
  };

  const availableSeats = flattenBusBlueprintSeats(blueprint).filter(
    (seat) => String(seat.status || 'available') === 'available',
  ).length;

  const stagePrice = resolveBusSegmentFare(busService, activeRoute, fromStopIndex, toStopIndex);

  res.status(200).json({
    success: true,
    data: {
      busServiceId: String(busService._id),
      scheduleId,
      travelDate,
      availableSeats,
      bus: serializeBusSearchResult({
        busService,
        schedule,
        travelDate,
        fromCity: requestedFromCity || activeRoute?.originCity || busService.route?.originCity,
        toCity: requestedToCity || activeRoute?.destinationCity || busService.route?.destinationCity,
        fromStopIndex,
        toStopIndex,
        stagePrice,
        availableSeats,
        isReturnRoute,
      }),
      blueprint,
    },
  });
};

// Customer-facing ticket code (agent desk tickets use the BAG prefix).
const createBusBookingCode = () =>
  `BUS${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

const creditBusReferralCommission = async (booking) => {
  const user = await User.findById(booking.userId).select('referredByAgent').lean();
  if (!user?.referredByAgent) {
    return;
  }

  const commissionResult = await creditAgentCommission({
    agentId: user.referredByAgent,
    bookingType: 'bus',
    commissionMode: 'referral',
    grossAmount: booking.amount || 0,
    referenceKey: `agent:bus:${String(booking._id)}`,
    title: `Referral bus booking commission for ${booking.bookingCode}`,
    metadata: {
      bookingId: String(booking._id),
      bookingCode: booking.bookingCode,
      userId: String(booking.userId || ''),
    },
  });

  booking.agentMeta = {
    ...(booking.agentMeta || {}),
    bookedByAgentId: user.referredByAgent,
    customerId: booking.userId,
    customerName: booking.passenger?.name || '',
    customerPhone: booking.passenger?.phone || '',
    commissionAmount: Number(commissionResult?.transaction?.amount || 0),
    commissionCreditedAt: commissionResult?.transaction?.createdAt || new Date(),
    commissionMode: 'referral',
  };
  await booking.save();
};

export const createBusBookingOrder = async (req, res) => {
  await ensureBusServiceEnabled();
  await cleanupExpiredBusSeatHolds();

  const isCashBooking = String(req.body?.paymentMethod || '').trim().toLowerCase() === 'cash';
  const userId = req.auth?.sub;
  const busServiceId = String(req.body?.busServiceId || '');
  const scheduleId = toCleanString(req.body?.scheduleId);
  const travelDate = normalizeBusTravelDate(req.body?.travelDate || req.body?.date);
  const requestedFromCity = toCleanString(req.body?.fromCity);
  const requestedToCity = toCleanString(req.body?.toCity);
  const fromStopIndex = Number.isFinite(Number(req.body?.fromStopIndex)) ? Number(req.body.fromStopIndex) : 0;
  const toStopIndex = Number.isFinite(Number(req.body?.toStopIndex)) ? Number(req.body.toStopIndex) : 1;
  const pickupStopPayload = req.body?.pickupStop || null;
  const dropStopPayload = req.body?.dropStop || null;

  const passenger = {
    name: toCleanString(req.body?.passenger?.name),
    age: Number(req.body?.passenger?.age || 0),
    gender: toCleanString(req.body?.passenger?.gender),
    phone: normalizePhone(req.body?.passenger?.phone),
    email: normalizeEmail(req.body?.passenger?.email),
  };
  const seatIds = Array.isArray(req.body?.seatIds)
    ? [...new Set(req.body.seatIds.map((item) => toCleanString(item)).filter(Boolean))]
    : [];

  if (!busServiceId || !scheduleId || seatIds.length === 0) {
    throw new ApiError(400, 'busServiceId, scheduleId and seatIds are required');
  }

  validateName(passenger.name);
  validatePhone(passenger.phone);
  validateEmail(passenger.email);

  if (!Number.isFinite(passenger.age) || passenger.age < 1 || passenger.age > 120) {
    throw new ApiError(400, 'Passenger age must be valid');
  }

  const busService = await BusService.findById(busServiceId).lean();
  if (!busService || String(busService.status || '') !== 'active') {
    throw new ApiError(404, 'Bus service not found');
  }

  const schedule = findBusSchedule(busService, scheduleId);
  if (!isScheduleAvailableOnDate(schedule, travelDate)) {
    throw new ApiError(404, 'Bus schedule not found for the selected date');
  }

  let activeRoute = busService.route;
  if (busService.returnRouteEnabled && requestedFromCity && requestedToCity) {
    const returnMatch = matchBusRouteSegment(busService.returnRoute, requestedFromCity, requestedToCity);
    if (returnMatch.matched) {
      activeRoute = busService.returnRoute;
    }
  }

  const availableSeatCells = flattenBusBlueprintSeats(busService.blueprint).filter(
    (seat) => String(seat.status || 'available') !== 'blocked',
  );
  const seatCellMap = new Map(availableSeatCells.map((seat) => [String(seat.id), seat]));
  const invalidSeat = seatIds.find((seatId) => !seatCellMap.has(seatId));
  if (invalidSeat) {
    throw new ApiError(400, `Seat ${invalidSeat} is not available for booking`);
  }

  const existingHolds = await BusSeatHold.find({
    busServiceId,
    scheduleId,
    travelDate,
    seatId: { $in: seatIds },
    status: { $in: ['held', 'booked'] },
  }).lean();

  const conflictingHold = existingHolds.find((h) =>
    doBusSegmentsOverlap(fromStopIndex, toStopIndex, h.fromStopIndex, h.toStopIndex),
  );
  if (conflictingHold) {
    throw new ApiError(400, `Seat ${conflictingHold.seatId} is already booked or held for this route segment`);
  }

  const amount = Math.round(
    seatIds.reduce(
      (sum, seatId) =>
        sum + resolveBusSegmentFare(busService, activeRoute, fromStopIndex, toStopIndex, seatCellMap.get(seatId)),
      0,
    ) * 100,
  ) / 100;

  if (amount <= 0) {
    throw new ApiError(400, 'Bus fare is not configured');
  }

  if (isCashBooking) {
    await ensureCashSeatBookingEnabled();
  }

  const { keyId, keySecret } = isCashBooking
    ? { keyId: '', keySecret: '' }
    : await resolveRazorpayCredentials();
  const amountPaise = Math.round(amount * 100);
  const compactUserId = String(userId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'usr';
  const receipt = `ubus_${compactUserId}_${Date.now().toString(36)}`;

  const order = isCashBooking
    ? null
    : await razorpayRequest({
        method: 'POST',
        path: '/orders',
        body: {
          amount: amountPaise,
          currency: busService.fareCurrency || 'INR',
          receipt,
          notes: {
            userId: String(userId || ''),
            busServiceId,
            scheduleId,
            travelDate,
            fromStopIndex: String(fromStopIndex),
            toStopIndex: String(toStopIndex),
            seats: seatIds.join(','),
          },
        },
        keyId,
        keySecret,
      });

  const expiresAt = isCashBooking ? null : new Date(Date.now() + BUS_HOLD_MINUTES * 60 * 1000);
  const bookingUser = await User.findById(userId).select('referredByAgent').lean();
  const booking = await BusBooking.create({
    userId,
    busServiceId,
    bookingCode: createBusBookingCode(),
    scheduleId,
    travelDate,
    seatIds,
    seatLabels: seatIds.map((seatId) => seatCellMap.get(seatId)?.label || seatId),
    passenger,
    amount,
    currency: busService.fareCurrency || 'INR',
    status: isCashBooking ? 'confirmed' : 'pending',
    expiresAt,
    agentMeta: {
      bookedByAgentId: bookingUser?.referredByAgent || null,
      customerId: userId,
      customerName: passenger?.name || '',
      customerPhone: passenger?.phone || '',
      commissionMode: bookingUser?.referredByAgent ? 'referral' : '',
    },
    routeSnapshot: {
      originCity: activeRoute?.originCity || busService.route?.originCity || '',
      destinationCity: activeRoute?.destinationCity || busService.route?.destinationCity || '',
      fromCity: requestedFromCity || activeRoute?.originCity || '',
      toCity: requestedToCity || activeRoute?.destinationCity || '',
      fromStopIndex,
      toStopIndex,
      pickupStop: pickupStopPayload || {
        id: '',
        city: requestedFromCity || activeRoute?.originCity || '',
        pointName: 'Boarding Point',
        time: schedule.departureTime || '',
      },
      dropStop: dropStopPayload || {
        id: '',
        city: requestedToCity || activeRoute?.destinationCity || '',
        pointName: 'Dropping Point',
        time: schedule.arrivalTime || '',
      },
      departureTime: schedule.departureTime || '',
      arrivalTime: schedule.arrivalTime || '',
      durationHours: activeRoute?.durationHours || busService.route?.durationHours || '',
      busName: busService.busName || '',
      operatorName: busService.operatorName || '',
      coachType: busService.coachType || '',
      busCategory: busService.busCategory || '',
      registrationNumber: busService.registrationNumber || '',
      driverName: busService.driverName || '',
      driverPhone: busService.driverPhone || '',
    },
    payment: {
      provider: isCashBooking ? 'cash' : 'razorpay',
      orderId: order?.id || '',
      status: isCashBooking ? 'paid' : 'pending',
      paidAt: isCashBooking ? new Date() : null,
    },
    cancellation: {
      allowed: normalizeBusCancellationRules(busService.cancellationRules).length > 0,
      notes: busService.cancellationPolicy || '',
    },
  });

  const holdToken = `hold_${booking._id}_${Date.now()}`;
  await BusSeatHold.insertMany(
    seatIds.map((seatId) => ({
      busServiceId,
      scheduleId,
      travelDate,
      seatId,
      bookingId: booking._id,
      userId,
      holdToken,
      fromStopIndex,
      toStopIndex,
      status: isCashBooking ? 'booked' : 'held',
      expiresAt,
    })),
  );

  if (isCashBooking) {
    await creditBusReferralCommission(booking);
  }

  res.status(201).json({
    success: true,
    data: {
      booking: serializeBusBooking(booking.toObject(), busService),
      razorpayOrder: order,
      keyId,
    },
    message: isCashBooking
      ? 'Bus booking confirmed with cash payment on boarding'
      : 'Bus booking order created successfully',
  });
};

export const verifyBusBookingPayment = async (req, res) => {
  await ensureBusServiceEnabled();
  await cleanupExpiredBusSeatHolds();

  const orderId = String(req.body?.razorpay_order_id || '');
  const paymentId = String(req.body?.razorpay_payment_id || '');
  const signature = String(req.body?.razorpay_signature || '');

  if (!orderId || !paymentId || !signature) {
    throw new ApiError(400, 'Payment verification fields are required');
  }

  const { keySecret } = await resolveRazorpayCredentials();
  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  if (expectedSignature !== signature) {
    throw new ApiError(400, 'Invalid payment signature');
  }

  const booking = await BusBooking.findOne({
    userId: req.auth?.sub,
    'payment.orderId': orderId,
  });

  if (!booking) {
    throw new ApiError(404, 'Bus booking not found');
  }

  const busService = booking.busServiceId
    ? await BusService.findById(booking.busServiceId)
        .select('registrationNumber driverName driverPhone cancellationPolicy cancellationRules schedules route rating ratingCount reviews')
        .lean()
    : null;

  if (String(booking.status) === 'confirmed') {
    return res.status(200).json({
      success: true,
      data: serializeBusBooking(booking, busService),
    });
  }

  if (String(booking.status) !== 'pending') {
    throw new ApiError(409, 'Bus booking is no longer payable');
  }

  if (booking.expiresAt && booking.expiresAt <= new Date()) {
    booking.status = 'expired';
    booking.payment.status = 'expired';
    await booking.save();
    await BusSeatHold.deleteMany({ bookingId: booking._id, status: 'held' });
    throw new ApiError(409, 'Seat hold expired before payment verification');
  }

  const holds = await BusSeatHold.find({
    bookingId: booking._id,
    status: 'held',
    expiresAt: { $gt: new Date() },
  }).lean();

  if (holds.length !== booking.seatIds.length) {
    booking.status = 'failed';
    booking.payment.status = 'seat_conflict';
    await booking.save();
    await BusSeatHold.deleteMany({ bookingId: booking._id, status: 'held' });
    throw new ApiError(409, 'Some selected seats are no longer reserved for this payment');
  }

  const claimedNow = await claimGatewayPayment({
    provider: 'razorpay',
    paymentId,
    orderId,
    purpose: 'bus_booking',
    ownerType: 'bus_booking',
    ownerId: String(booking._id),
    amount: Number(booking.amount || 0),
  });
  if (!claimedNow) {
    const confirmedBooking = await BusBooking.findById(booking._id).lean();
    return res.status(200).json({
      success: true,
      data: serializeBusBooking(confirmedBooking, busService),
    });
  }

  booking.status = 'confirmed';
  booking.payment.paymentId = paymentId;
  booking.payment.signature = signature;
  booking.payment.status = 'paid';
  booking.payment.paidAt = new Date();
  await booking.save();

  await BusSeatHold.updateMany(
    { bookingId: booking._id, status: 'held' },
    {
      $set: {
        status: 'booked',
        expiresAt: null,
      },
    },
  );

  await creditBusReferralCommission(booking);

  res.status(201).json({
    success: true,
    data: serializeBusBooking(booking, busService),
  });
};

export const getMyBusBookingById = async (req, res) => {
  await ensureBusServiceEnabled();
  await cleanupExpiredBusSeatHolds();

  const bookingId = String(req.params?.id || '').trim();
  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new ApiError(400, 'Valid bus booking id is required');
  }

  const booking = await BusBooking.findOne({
    _id: bookingId,
    userId: req.auth?.sub,
  }).lean();

  if (!booking) {
    throw new ApiError(404, 'Bus booking not found');
  }

  const busService = booking.busServiceId
    ? await BusService.findById(booking.busServiceId)
        .select('registrationNumber driverName driverPhone cancellationPolicy cancellationRules schedules route rating ratingCount reviews')
        .lean()
    : null;

  res.status(200).json({
    success: true,
    data: serializeBusBooking(booking, busService),
  });
};

export const getMyBusBookingCheckInQr = async (req, res) => {
  await ensureBusServiceEnabled();
  await cleanupExpiredBusSeatHolds();

  const bookingId = String(req.params?.id || '').trim();
  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new ApiError(400, 'Valid bus booking id is required');
  }

  const booking = await BusBooking.findOne({
    _id: bookingId,
    userId: req.auth?.sub,
  }).lean();

  if (!booking) {
    throw new ApiError(404, 'Bus booking not found');
  }

  const cancelledSeatIds = new Set(
    (Array.isArray(booking.cancelledSeats) ? booking.cancelledSeats : [])
      .map((seat) => toCleanString(seat?.seatId))
      .filter(Boolean),
  );
  const activeSeatCount = (Array.isArray(booking.seatIds) ? booking.seatIds : [])
    .filter((seatId) => !cancelledSeatIds.has(toCleanString(seatId))).length;

  if (String(booking.status || '') !== 'confirmed' || activeSeatCount <= 0) {
    throw new ApiError(409, 'Only confirmed active bus tickets can generate a boarding QR');
  }

  const token = signBusCheckInToken(booking);
  const qrValue = JSON.stringify({
    type: 'bus_ticket_checkin',
    token,
  });
  const qrDataUrl = await QRCode.toDataURL(qrValue, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 260,
  });

  res.status(200).json({
    success: true,
    data: {
      bookingId: String(booking._id),
      bookingCode: booking.bookingCode || '',
      qrValue,
      qrDataUrl,
      token,
      checkIn: {
        status: booking.checkIn?.status || 'pending',
        checkedInAt: booking.checkIn?.checkedInAt || null,
        method: booking.checkIn?.method || '',
        lastScanAt: booking.checkIn?.lastScanAt || null,
      },
      passenger: booking.passenger || {},
      seats: {
        labels: Array.isArray(booking.seatLabels) ? booking.seatLabels : [],
        activeCount: activeSeatCount,
      },
      expiresInDays: 30,
    },
  });
};

export const submitMyBusBookingReview = async (req, res) => {
  await ensureBusServiceEnabled();

  const bookingId = String(req.params?.id || '').trim();
  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new ApiError(400, 'Valid bus booking id is required');
  }

  const rating = Number(req.body?.rating || 0);
  const comment = toCleanString(req.body?.comment);

  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new ApiError(400, 'rating must be an integer between 1 and 5');
  }

  const booking = await BusBooking.findOne({
    _id: bookingId,
    userId: req.auth?.sub,
  }).lean();

  if (!booking) {
    throw new ApiError(404, 'Bus booking not found');
  }

  const busService = booking.busServiceId
    ? await BusService.findById(booking.busServiceId)
    : null;

  if (!busService) {
    throw new ApiError(404, 'Bus service not found');
  }

  const schedule = findBusSchedule(busService, booking.scheduleId);
  const arrivalTime = schedule?.arrivalTime || booking?.routeSnapshot?.arrivalTime || '';
  const arrivalDateTime = parseBusDateTime(booking.travelDate, arrivalTime);

  if (!arrivalDateTime || Number.isNaN(arrivalDateTime.getTime())) {
    throw new ApiError(409, 'Bus arrival time is unavailable, so rating is not open yet');
  }

  if (arrivalDateTime.getTime() > Date.now()) {
    throw new ApiError(409, 'You can rate this bus after the trip is completed');
  }

  const existingReviewIndex = Array.isArray(busService.reviews)
    ? busService.reviews.findIndex((item) => String(item?.bookingId || '') === bookingId)
    : -1;

  if (existingReviewIndex >= 0) {
    const existingReview = busService.reviews[existingReviewIndex];
    busService.totalRatingScore = Math.max(0, Number(busService.totalRatingScore || 0) - Number(existingReview.rating || 0) + rating);
    busService.reviews[existingReviewIndex].rating = rating;
    busService.reviews[existingReviewIndex].comment = comment;
    busService.reviews[existingReviewIndex].reviewedAt = new Date();
  } else {
    busService.reviews.push({
      userId: req.auth?.sub,
      bookingId,
      rating,
      comment,
      reviewedAt: new Date(),
    });
    busService.ratingCount = Number(busService.ratingCount || 0) + 1;
    busService.totalRatingScore = Number(busService.totalRatingScore || 0) + rating;
  }

  busService.rating = Number((Number(busService.totalRatingScore || 0) / Math.max(1, Number(busService.ratingCount || 0))).toFixed(1));
  await busService.save();

  res.status(200).json({
    success: true,
    message: 'Bus rating saved successfully',
    data: serializeBusBooking(booking, busService.toObject()),
  });
};

export const cancelMyBusBooking = async (req, res) => {
  await ensureBusServiceEnabled();
  await cleanupExpiredBusSeatHolds();

  const bookingId = String(req.params?.id || '').trim();
  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new ApiError(400, 'Valid bus booking id is required');
  }

  const booking = await BusBooking.findOne({
    _id: bookingId,
    userId: req.auth?.sub,
  });

  if (!booking) {
    throw new ApiError(404, 'Bus booking not found');
  }

  if (String(booking.status || '') === 'cancelled') {
    return res.status(200).json({
      success: true,
      data: serializeBusBooking(booking),
      message: 'Bus booking was already cancelled',
    });
  }

  if (String(booking.status || '') !== 'confirmed') {
    throw new ApiError(409, 'Only confirmed bus bookings can be cancelled');
  }

  const busService = await BusService.findById(booking.busServiceId).lean();
  if (!busService) {
    throw new ApiError(404, 'Bus service not found for this booking');
  }

  const selectedSeatIds = Array.isArray(req.body?.seatIds) && req.body.seatIds.length > 0
    ? [...new Set(req.body.seatIds.map((item) => toCleanString(item)).filter(Boolean))]
    : [];
  const originalSeatIds = Array.isArray(booking.seatIds) ? booking.seatIds : [];
  const originalSeatLabels = Array.isArray(booking.seatLabels) ? booking.seatLabels : [];
  const cancelledSeats = Array.isArray(booking.cancelledSeats) ? booking.cancelledSeats : [];
  const cancelledSeatIds = new Set(
    cancelledSeats.map((item) => toCleanString(item?.seatId)).filter(Boolean),
  );
  const activeSeats = originalSeatIds
    .map((seatId, index) => ({
      seatId: toCleanString(seatId),
      seatLabel: originalSeatLabels[index] || seatId,
    }))
    .filter((item) => item.seatId && !cancelledSeatIds.has(item.seatId));
  const seatsToCancel = selectedSeatIds.length > 0
    ? activeSeats.filter((item) => selectedSeatIds.includes(item.seatId))
    : activeSeats;

  if (seatsToCancel.length === 0) {
    throw new ApiError(400, 'Select at least one active seat to cancel');
  }

  if (selectedSeatIds.length > 0 && seatsToCancel.length !== selectedSeatIds.length) {
    throw new ApiError(409, 'Some selected seats are already cancelled or not part of this booking');
  }

  const cancellationQuote = buildBusPartialCancellationQuote({
    booking,
    busService,
    seatIds: seatsToCancel.map((item) => item.seatId),
    travelDateOverride: req.body?.travelDate || req.body?.date,
  });
  if (!cancellationQuote.allowed) {
    throw new ApiError(409, cancellationQuote.reason || 'This booking can no longer be cancelled');
  }

  // Only one cancellation may run per booking at a time, otherwise two quick taps
  // would both issue a gateway refund. A stale lock (crashed request) expires.
  const lockedBooking = await BusBooking.findOneAndUpdate(
    {
      _id: booking._id,
      status: 'confirmed',
      $or: [
        { cancellationLockedAt: null },
        { cancellationLockedAt: { $lt: new Date(Date.now() - 2 * 60 * 1000) } },
      ],
    },
    { $set: { cancellationLockedAt: new Date() } },
  );
  if (!lockedBooking) {
    throw new ApiError(409, 'A cancellation for this booking is already in progress');
  }

  try {
    const cancelledAt = new Date();
    let refundPayload = null;
    // Cash and agent-desk tickets were not paid through the gateway, so there is
    // nothing to refund online; the operator settles those offline.
    const isGatewayPaid = String(booking.payment?.provider || '').trim().toLowerCase() === 'razorpay';

    if (cancellationQuote.refundAmount > 0 && isGatewayPaid) {
      const paymentId = toCleanString(booking.payment?.paymentId);
      if (!paymentId) {
        throw new ApiError(409, 'This booking cannot be refunded because the payment reference is missing');
      }

      const { keyId, keySecret } = await resolveRazorpayCredentials();
      refundPayload = await razorpayRequest({
        method: 'POST',
        path: `/payments/${paymentId}/refund`,
        body: {
          amount: Math.round(cancellationQuote.refundAmount * 100),
          notes: {
            bookingId: String(booking._id),
            bookingCode: booking.bookingCode || '',
            cancelledSeats: seatsToCancel.map((item) => item.seatLabel || item.seatId).join(', '),
          },
        },
        keyId,
        keySecret,
      });
    }

    const perSeatRefundAmount = seatsToCancel.length > 0
      ? Math.round((cancellationQuote.refundAmount / seatsToCancel.length) * 100) / 100
      : 0;
    const perSeatChargeAmount = seatsToCancel.length > 0
      ? Math.round((cancellationQuote.chargeAmount / seatsToCancel.length) * 100) / 100
      : 0;

    booking.cancelledSeats = [
      ...cancelledSeats,
      ...seatsToCancel.map((item, index) => ({
        seatId: item.seatId,
        seatLabel: item.seatLabel,
        cancelledAt,
        refundAmount: index === seatsToCancel.length - 1
          ? Math.max(0, Math.round((cancellationQuote.refundAmount - (perSeatRefundAmount * (seatsToCancel.length - 1))) * 100) / 100)
          : perSeatRefundAmount,
        chargeAmount: index === seatsToCancel.length - 1
          ? Math.max(0, Math.round((cancellationQuote.chargeAmount - (perSeatChargeAmount * (seatsToCancel.length - 1))) * 100) / 100)
          : perSeatChargeAmount,
        refundStatus: refundPayload ? (refundPayload.status || 'processed') : 'not_applicable',
        refundId: refundPayload?.id || '',
        refundProcessedAt: refundPayload?.created_at ? new Date(Number(refundPayload.created_at) * 1000) : cancelledAt,
        notes: cancellationQuote.notes || '',
      })),
    ];

    const remainingActiveSeatCount = activeSeats.length - seatsToCancel.length;
    booking.status = remainingActiveSeatCount <= 0 ? 'cancelled' : 'confirmed';
    booking.cancelledAt = remainingActiveSeatCount <= 0 ? cancelledAt : null;
    booking.cancellation = {
      allowed: remainingActiveSeatCount > 0,
      appliedRuleId: cancellationQuote.appliedRuleId,
      appliedRuleLabel: cancellationQuote.appliedRuleLabel,
      refundType: cancellationQuote.refundType,
      refundValue: cancellationQuote.refundValue,
      hoursBeforeDeparture: cancellationQuote.hoursBeforeDeparture,
      refundAmount: cancellationQuote.refundAmount,
      chargeAmount: cancellationQuote.chargeAmount,
      notes: cancellationQuote.notes,
    };
    booking.payment.status = refundPayload
      ? (remainingActiveSeatCount <= 0 ? 'refunded' : 'partially_refunded')
      : (remainingActiveSeatCount <= 0 ? 'cancelled' : booking.payment.status || 'paid');

    await handleBusBookingCommissionReversal({
      booking,
      seatsToCancel,
      activeSeats,
      isFullCancellation: remainingActiveSeatCount <= 0,
      cancelledAt,
    });

    booking.cancellationLockedAt = null;
    await booking.save();

    await BusSeatHold.deleteMany({
      bookingId: booking._id,
      status: { $in: ['held', 'booked'] },
      seatId: { $in: seatsToCancel.map((item) => item.seatId) },
    });

    res.status(200).json({
      success: true,
      data: serializeBusBooking(booking, busService),
      message:
        cancellationQuote.refundAmount > 0 && isGatewayPaid
          ? (remainingActiveSeatCount <= 0
            ? 'Bus booking cancelled successfully and Razorpay refund was initiated.'
            : 'Selected seats cancelled successfully and Razorpay refund was initiated.')
          : (remainingActiveSeatCount <= 0
            ? 'Bus booking cancelled successfully.'
            : 'Selected seats cancelled successfully.'),
    });
  } catch (error) {
    await BusBooking.updateOne({ _id: booking._id }, { $set: { cancellationLockedAt: null } }).catch(() => {});
    throw error;
  }
};

export const createRentalQuoteRequest = async (req, res) => {
  const payload = req.body || {};
  const vehicleTypeId = String(payload.vehicleTypeId || '').trim();
  const contactName = toCleanString(payload.contactName);
  const contactPhone = normalizePhone(payload.contactPhone);
  const contactEmail = normalizeEmail(payload.contactEmail);
  const specialRequirements = toCleanString(payload.specialRequirements);
  const pickupLocation = toCleanString(payload.pickupLocation);
  const dropLocation = toCleanString(payload.dropLocation);
  const requestedHours = Math.max(0, Number(payload.requestedHours || 0));
  const seatsNeeded = Math.max(1, Number(payload.seatsNeeded || 1));
  const luggageNeeded = Math.max(0, Number(payload.luggageNeeded || 0));

  if (!mongoose.Types.ObjectId.isValid(vehicleTypeId)) {
    throw new ApiError(400, 'Valid rental vehicle is required');
  }

  if (!contactName || contactName.length < 2) {
    throw new ApiError(400, 'Contact name is required');
  }

  validatePhone(contactPhone);
  validateEmail(contactEmail);

  const vehicle = await RentalVehicleType.findById(vehicleTypeId).lean();
  if (!vehicle || vehicle.active === false || vehicle.status !== 'active') {
    throw new ApiError(404, 'Rental vehicle not found');
  }

  const pickupDateTime = payload.pickupDateTime ? new Date(payload.pickupDateTime) : null;
  const returnDateTime = payload.returnDateTime ? new Date(payload.returnDateTime) : null;

  const request = await RentalQuoteRequest.create({
    userId: req.auth?.sub && mongoose.Types.ObjectId.isValid(req.auth.sub) ? req.auth.sub : null,
    vehicleTypeId,
    vehicleName: vehicle.name || '',
    vehicleCategory: vehicle.vehicleCategory || '',
    contactName,
    contactPhone,
    contactEmail,
    requestedHours,
    pickupDateTime: pickupDateTime && !Number.isNaN(pickupDateTime.getTime()) ? pickupDateTime : null,
    returnDateTime: returnDateTime && !Number.isNaN(returnDateTime.getTime()) ? returnDateTime : null,
    seatsNeeded,
    luggageNeeded,
    pickupLocation,
    dropLocation,
    specialRequirements,
    status: 'pending',
  });

  return res.status(201).json({
    success: true,
    data: serializeRentalQuoteRequest(request.toObject()),
    message: 'Rental quote request submitted successfully',
  });
};

const loadBookableRentalVehicle = async (vehicleTypeId) => {
  const normalizedId = String(vehicleTypeId || '').trim();
  if (!mongoose.Types.ObjectId.isValid(normalizedId)) {
    throw new ApiError(400, 'Valid rental vehicle is required');
  }

  const vehicle = await RentalVehicleType.findById(normalizedId).lean();
  if (!vehicle || vehicle.active === false || vehicle.status !== 'active') {
    throw new ApiError(404, 'Rental vehicle not found');
  }

  return vehicle;
};

const resolveRentalAdvanceAmount = (vehicle = {}, totalCost = 0) => {
  const advance = vehicle?.advancePayment || {};
  if (!advance.enabled) {
    return 0;
  }

  const configuredAmount = Math.max(0, Number(advance.amount || 0));
  const amount = String(advance.paymentMode || 'fixed').trim().toLowerCase() === 'percentage'
    ? (Math.max(0, Number(totalCost || 0)) * configuredAmount) / 100
    : configuredAmount;

  return Math.round(amount * 100) / 100;
};

// Same rule the booking screen shows: package price plus every started extra hour.
const computeRentalCharge = ({ vehicle, packageId, requestedHours }) => {
  const selectedPackage = (Array.isArray(vehicle?.pricing) ? vehicle.pricing : []).find(
    (item) => String(item?.id || '') === String(packageId || '') && item?.active !== false,
  );

  if (!selectedPackage) {
    throw new ApiError(400, 'Select an available rental package');
  }

  const includedHours = Math.max(1, Number(selectedPackage.durationHours || 0));
  const extraHours = Math.max(0, Number(requestedHours || 0) - includedHours);
  const totalCost = Number(selectedPackage.price || 0)
    + Math.ceil(extraHours) * Math.max(0, Number(selectedPackage.extraHourPrice || 0));

  return {
    selectedPackage,
    totalCost: Math.round(totalCost * 100) / 100,
  };
};

// Re-checks, against the gateway or the wallet ledger, that the advance the client
// says it paid was really paid, by this user, for this amount, and only once.
const verifyRentalAdvancePaymentForBooking = async ({ userId, bookingReference, payment = {}, expectedAmount }) => {
  const provider = toCleanString(payment.provider).toLowerCase();
  const claimBase = {
    purpose: 'rental_advance',
    ownerType: 'rental_booking',
    ownerId: `${userId}:${bookingReference}`,
    amount: expectedAmount,
  };

  if (provider === 'razorpay') {
    const orderId = toCleanString(payment.orderId || payment.razorpay_order_id);
    const paymentId = toCleanString(payment.paymentId || payment.razorpay_payment_id);
    const signature = toCleanString(payment.signature || payment.razorpay_signature);
    if (!orderId || !paymentId || !signature) {
      throw new ApiError(400, 'Rental advance payment details are missing');
    }

    const { keyId, keySecret } = await resolveRazorpayCredentials();
    const expectedSignature = crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
    if (expectedSignature !== signature) {
      throw new ApiError(400, 'Invalid payment signature');
    }

    const order = await razorpayRequest({ method: 'GET', path: `/orders/${encodeURIComponent(orderId)}`, keyId, keySecret });
    if (
      Number(order?.amount) !== Math.round(expectedAmount * 100)
      || String(order?.notes?.userId || '') !== String(userId)
      || String(order?.notes?.purpose || '') !== 'rental_advance_payment'
    ) {
      throw new ApiError(400, 'Payment does not match this rental booking');
    }

    await claimGatewayPayment({ ...claimBase, provider: 'razorpay', paymentId, orderId });
    return { provider: 'razorpay', orderId, paymentId, signature };
  }

  if (provider === 'phonepe') {
    const merchantTransactionId = toCleanString(payment.merchantTransactionId || payment.orderId);
    const compactUserId = String(userId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8);
    if (!merchantTransactionId.startsWith('URNT') || !compactUserId || !merchantTransactionId.endsWith(compactUserId)) {
      throw new ApiError(400, 'Payment does not match this rental booking');
    }

    const { clientId, clientSecret, clientVersion, environment } = await resolvePhonePeCredentials();
    const status = await phonePeRequest({
      method: 'GET',
      path: `/checkout/v2/order/${encodeURIComponent(merchantTransactionId)}/status?details=false`,
      clientId,
      clientSecret,
      clientVersion,
      environment,
    });
    const latestPayment = Array.isArray(status?.paymentDetails) ? status.paymentDetails[0] || {} : {};
    const state = String(status?.state || latestPayment?.state || '').trim().toUpperCase();
    const paidAmount = Math.round(Number(status?.amount || latestPayment?.amount || 0)) / 100;
    if (state !== 'COMPLETED' || Math.abs(paidAmount - expectedAmount) > 0.001) {
      throw new ApiError(400, 'Rental advance payment is not completed');
    }

    await claimGatewayPayment({ ...claimBase, provider: 'phonepe', paymentId: merchantTransactionId, orderId: merchantTransactionId });
    return {
      provider: 'phonepe',
      orderId: merchantTransactionId,
      paymentId: toCleanString(latestPayment?.transactionId || merchantTransactionId),
      signature: '',
    };
  }

  if (provider === 'wallet') {
    const referenceKey = `rental_advance_${bookingReference}`;
    const wallet = await UserWallet.findOne({ userId, 'transactions.referenceKey': referenceKey })
      .select('transactions')
      .lean();
    const debit = (wallet?.transactions || []).find(
      (item) => item?.kind === 'debit' && String(item.referenceKey || '') === referenceKey,
    );
    if (!debit || Math.abs(Number(debit.amount || 0) - expectedAmount) > 0.001) {
      throw new ApiError(400, 'Rental advance was not paid from the wallet');
    }

    await claimGatewayPayment({ ...claimBase, provider: 'wallet', paymentId: `${userId}:${referenceKey}` });
    return { provider: 'wallet', orderId: '', paymentId: bookingReference, signature: '' };
  }

  throw new ApiError(400, 'Rental advance payment is required for this vehicle');
};

export const createRentalBookingRequest = async (req, res) => {
  const payload = req.body || {};
  const vehicleTypeId = String(payload.vehicleTypeId || payload.vehicleId || '').trim();
  const bookingReference = toCleanString(payload.bookingReference) || `RNT-${Date.now().toString(36).slice(-6).toUpperCase()}`;
  const paymentMethod = toCleanString(payload.paymentMethod).toLowerCase();
  const paymentMethodLabel = toCleanString(payload.paymentMethodLabel);
  const kycCompleted = Boolean(payload.kycCompleted);

  if (!mongoose.Types.ObjectId.isValid(vehicleTypeId)) {
    throw new ApiError(400, 'Valid rental vehicle is required');
  }

  const pickupDateTime = payload.pickupDateTime ? new Date(payload.pickupDateTime) : null;
  const returnDateTime = payload.returnDateTime ? new Date(payload.returnDateTime) : null;

  if (!pickupDateTime || Number.isNaN(pickupDateTime.getTime())) {
    throw new ApiError(400, 'Valid pickup date and time is required');
  }

  if (!returnDateTime || Number.isNaN(returnDateTime.getTime())) {
    throw new ApiError(400, 'Valid return date and time is required');
  }

  if (returnDateTime <= pickupDateTime) {
    throw new ApiError(400, 'Return date and time must be after pickup');
  }

  const [vehicle, user] = await Promise.all([
    RentalVehicleType.findById(vehicleTypeId).lean(),
    User.findById(req.auth?.sub).lean(),
  ]);

  if (!vehicle || vehicle.active === false || vehicle.status !== 'active') {
    throw new ApiError(404, 'Rental vehicle not found');
  }

  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  // A booking, once submitted, is never rewritten from the client: a retry of the
  // same submit gets the stored booking back unchanged.
  const existingRequest = await RentalBookingRequest.findOne({ bookingReference }).lean();
  if (existingRequest) {
    if (String(existingRequest.userId) !== String(user._id)) {
      throw new ApiError(409, 'Booking reference is already in use');
    }
    return res.status(200).json({
      success: true,
      data: serializeRentalBookingRequest(existingRequest),
      message: 'Rental booking request already submitted',
    });
  }

  const requestedHours = Math.max(
    0,
    Math.round((((returnDateTime.getTime() - pickupDateTime.getTime()) / 3600000) + Number.EPSILON) * 100) / 100,
  );

  const requestedPackage = payload.selectedPackage || {};
  const { selectedPackage, totalCost } = computeRentalCharge({
    vehicle,
    packageId: requestedPackage.id || requestedPackage.packageId,
    requestedHours,
  });
  const payableNow = resolveRentalAdvanceAmount(vehicle, totalCost);
  const advancePaymentLabel = toCleanString(vehicle.advancePayment?.label) || 'Advance booking payment';
  const serviceLocation = payload.serviceLocation || {};
  const paymentPayload = payload.payment || {};
  const verifiedPayment = payableNow > 0
    ? await verifyRentalAdvancePaymentForBooking({
        userId: String(user._id),
        bookingReference,
        payment: paymentPayload,
        expectedAmount: payableNow,
      })
    : null;
  const paymentStatus = verifiedPayment ? 'paid' : 'not_required';
  const kycDocumentsPayload = payload.kycDocuments || {};
  const normalizedDrivingLicenseUrl = toCleanString(
    kycDocumentsPayload.drivingLicense?.imageUrl ||
      kycDocumentsPayload.drivingLicense?.secureUrl ||
      kycDocumentsPayload.drivingLicense?.url ||
      '',
  );
  const normalizedAadhaarUrl = toCleanString(
    kycDocumentsPayload.aadhaarCard?.imageUrl ||
      kycDocumentsPayload.aadhaarCard?.secureUrl ||
      kycDocumentsPayload.aadhaarCard?.url ||
      '',
  );
  const requestedLocationId = toCleanString(serviceLocation.id || serviceLocation._id || serviceLocation.locationId || '');
  const allowedServiceStoreIds = Array.isArray(vehicle.serviceStoreIds)
    ? vehicle.serviceStoreIds.filter((item) => mongoose.Types.ObjectId.isValid(item))
    : [];
  const matchingServiceCenters = allowedServiceStoreIds.length
    ? await ServiceStore.find({
        _id: { $in: allowedServiceStoreIds },
        ...(requestedLocationId ? { service_location_id: requestedLocationId } : {}),
      })
        .select('_id')
        .lean()
    : [];

  const update = {
    userId: user._id,
    bookingReference,
    vehicleTypeId,
    vehicleName: vehicle.name || '',
    vehicleCategory: vehicle.vehicleCategory || '',
    vehicleImage: vehicle.image || '',
    serviceCenterIds: matchingServiceCenters.map((item) => item._id),
    selectedPackage: {
      packageId: toCleanString(selectedPackage.id),
      label: toCleanString(selectedPackage.label),
      durationHours: Math.max(0, Number(selectedPackage.durationHours || 0)),
      price: Math.max(0, Number(selectedPackage.price || 0)),
      extraHourPrice: Math.max(0, Number(selectedPackage.extraHourPrice || 0)),
    },
    serviceLocation: {
      locationId: toCleanString(serviceLocation.id || serviceLocation._id || serviceLocation.locationId || ''),
      name: toCleanString(serviceLocation.name),
      address: toCleanString(serviceLocation.address),
      city: toCleanString(serviceLocation.city || serviceLocation.country),
      latitude: Number.isFinite(Number(serviceLocation.latitude)) ? Number(serviceLocation.latitude) : null,
      longitude: Number.isFinite(Number(serviceLocation.longitude)) ? Number(serviceLocation.longitude) : null,
      distanceKm: Number.isFinite(Number(serviceLocation.distanceKm)) ? Number(serviceLocation.distanceKm) : null,
    },
    pickupDateTime,
    returnDateTime,
    requestedHours,
    totalCost,
    payableNow,
    advancePaymentLabel,
    paymentStatus,
    paymentMethod,
    paymentMethodLabel,
    payment: {
      provider: verifiedPayment?.provider || 'none',
      status: paymentStatus,
      amount: payableNow,
      currency: 'INR',
      orderId: verifiedPayment?.orderId || '',
      paymentId: verifiedPayment?.paymentId || '',
      signature: verifiedPayment?.signature || '',
    },
    contactName: toCleanString(user.name),
    contactPhone: toCleanString(user.phone),
    contactEmail: toCleanString(user.email),
    kycCompleted,
    kycDocuments: {
      drivingLicense: {
        imageUrl: normalizedDrivingLicenseUrl,
        fileName: toCleanString(
          kycDocumentsPayload.drivingLicense?.fileName || 'driving-license',
        ),
        uploadedAt:
          normalizedDrivingLicenseUrl &&
          kycDocumentsPayload.drivingLicense?.uploadedAt
            ? new Date(kycDocumentsPayload.drivingLicense.uploadedAt)
            : normalizedDrivingLicenseUrl
              ? new Date()
              : null,
      },
      aadhaarCard: {
        imageUrl: normalizedAadhaarUrl,
        fileName: toCleanString(
          kycDocumentsPayload.aadhaarCard?.fileName || 'aadhaar-card',
        ),
        uploadedAt:
          normalizedAadhaarUrl &&
          kycDocumentsPayload.aadhaarCard?.uploadedAt
            ? new Date(kycDocumentsPayload.aadhaarCard.uploadedAt)
            : normalizedAadhaarUrl
              ? new Date()
              : null,
      },
    },
  };

  const request = (await RentalBookingRequest.create({
    ...update,
    status: 'pending',
    adminNote: '',
  })).toObject();

  return res.status(201).json({
    success: true,
    data: serializeRentalBookingRequest(request),
    message: 'Rental booking request submitted successfully',
  });
};

export const getMyActiveRentalBooking = async (req, res) => {
  const userId = resolveAuthenticatedUserObjectId(req);

  if (!userId) {
    return res.status(200).json({
      success: true,
      data: null,
    });
  }

  const item = await RentalBookingRequest.findOne({
    userId,
    status: { $in: ['assigned', 'confirmed', 'end_requested'] },
  })
    .populate('vehicleTypeId', 'pricing')
    .sort({ updatedAt: -1, createdAt: -1 })
    .lean();

  if (!item) {
    return res.status(200).json({
      success: true,
      data: null,
    });
  }

  const metrics = computeRentalRideMetrics(item);
  const effectiveMetrics = ['end_requested', 'completed'].includes(String(item.status || ''))
    ? computeRentalRideMetrics(item, item.completionRequestedAt || item.completedAt || new Date())
    : metrics;

  return res.status(200).json({
    success: true,
    data: {
      ...serializeRentalBookingRequest(item),
      rideMetrics: effectiveMetrics,
    },
  });
};

export const listMyRentalBookings = async (req, res) => {
  const page = toPositiveInteger(req.query?.page, 1);
  const limit = Math.min(20, toPositiveInteger(req.query?.limit, 10));
  const userId = resolveAuthenticatedUserObjectId(req);

  if (!userId) {
    return res.status(200).json({
      success: true,
      data: {
        results: [],
        pagination: buildPagination({ page, limit, total: 0 }),
      },
    });
  }

  const query = {
    userId,
  };

  const [items, total] = await Promise.all([
    RentalBookingRequest.find(query)
      .sort({ updatedAt: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    RentalBookingRequest.countDocuments(query),
  ]);

  return res.status(200).json({
    success: true,
    data: {
      results: items.map((item) => serializeRentalBookingRequest(item)),
      pagination: buildPagination({ page, limit, total }),
    },
  });
};

export const endMyActiveRentalRide = async (req, res) => {
  const bookingId = String(req.params?.id || '').trim();
  const userId = resolveAuthenticatedUserObjectId(req);

  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new ApiError(400, 'Valid rental booking id is required');
  }

  if (!userId) {
    throw new ApiError(401, 'Authenticated user id is invalid');
  }

  const item = await RentalBookingRequest.findOne({
    _id: bookingId,
    userId,
  });

  if (!item) {
    throw new ApiError(404, 'Rental booking not found');
  }

  if (!['assigned', 'confirmed'].includes(String(item.status || ''))) {
    throw new ApiError(409, 'This rental ride cannot be ended right now');
  }

  const completionRequestedAt = new Date();
  const metrics = computeRentalRideMetrics(item, completionRequestedAt);

  item.status = 'end_requested';
  item.completionRequestedAt = completionRequestedAt;
  item.completedAt = null;
  item.finalCharge = metrics.currentCharge;
  item.finalElapsedMinutes = metrics.elapsedMinutes;

  await item.save();

  return res.status(200).json({
    success: true,
    data: {
      ...serializeRentalBookingRequest(item.toObject()),
      rideMetrics: {
        ...metrics,
        currentCharge: item.finalCharge,
      },
    },
    message: 'Rental ride end request sent for admin review',
  });
};

export const updateMyActiveRentalLocation = async (req, res) => {
  const userId = resolveAuthenticatedUserObjectId(req);

  if (!userId) {
    throw new ApiError(401, 'Authenticated user id is invalid');
  }

  const payload = await updateUserRentalTracking({
    bookingId: String(req.params?.id || '').trim(),
    userId,
    status: req.body?.status,
    coordinates: req.body?.coordinates,
    heading: req.body?.heading,
    speed: req.body?.speed,
    accuracyMeters: req.body?.accuracyMeters,
    capturedAt: req.body?.capturedAt,
  });

  return res.status(200).json({
    success: true,
    data: payload,
    message: 'Rental tracking updated successfully',
  });
};

export const listMyBusBookings = async (req, res) => {
  await ensureBusServiceEnabled();
  await cleanupExpiredBusSeatHolds();

  const page = toPositiveInteger(req.query?.page, 1);
  const limit = Math.min(20, toPositiveInteger(req.query?.limit, 10));
  const normalizedStatus = toCleanString(req.query?.status).toLowerCase();
  const normalizedTripState = toCleanString(req.query?.tripState).toLowerCase();
  const allowedStatuses = new Set(['pending', 'confirmed', 'failed', 'expired', 'cancelled']);
  const query = {
    userId: req.auth?.sub,
    ...(allowedStatuses.has(normalizedStatus) ? { status: normalizedStatus } : {}),
  };

  const items = await BusBooking.find(query)
    .sort({ createdAt: -1 })
    .lean();

  const busServiceIds = [...new Set(items.map((item) => String(item.busServiceId || '')).filter(Boolean))];
  const busServices = busServiceIds.length > 0
    ? await BusService.find({ _id: { $in: busServiceIds } })
        .select('registrationNumber driverName driverPhone cancellationRules schedules route')
        .lean()
    : [];
  const busServiceMap = new Map(busServices.map((item) => [String(item._id), item]));

  const serializedItems = items.map((item) =>
    serializeBusBooking(item, busServiceMap.get(String(item.busServiceId || '')) || null));
  const filteredItems = serializedItems.filter((item) => {
    if (normalizedTripState === 'completed') {
      return Boolean(item?.review?.tripCompleted);
    }

    if (normalizedTripState === 'upcoming') {
      return !item?.review?.tripCompleted && !['cancelled', 'failed', 'expired'].includes(String(item?.status || '').toLowerCase());
    }

    if (normalizedTripState === 'cancelled') {
      return String(item?.status || '').toLowerCase() === 'cancelled';
    }

    return true;
  });

  const total = filteredItems.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, totalPages);
  const skip = (safePage - 1) * limit;
  const pageItems = filteredItems.slice(skip, skip + limit);

  res.status(200).json({
    success: true,
    data: {
      results: pageItems,
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
        hasNextPage: safePage < totalPages,
        hasPrevPage: safePage > 1,
      },
    },
  });
};

export const getUserEmergencyContacts = async (req, res) => {
  const user = await User.findById(req.auth?.sub);
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  const contacts = Array.isArray(user.emergencyContacts) ? user.emergencyContacts : [];
  res.json({
    success: true,
    data: {
      results: contacts.map((c) => ({
        id: String(c._id),
        name: c.name,
        phone: c.phone,
        relationship: c.relationship,
      })),
    },
  });
};

export const addUserEmergencyContact = async (req, res) => {
  const user = await User.findById(req.auth?.sub);
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  const { name, phone, relationship } = req.body || {};
  if (!name || !phone) {
    throw new ApiError(400, 'name and phone are required');
  }

  const contacts = Array.isArray(user.emergencyContacts) ? user.emergencyContacts : [];
  if (contacts.length >= 5) {
    throw new ApiError(400, 'Maximum 5 emergency contacts allowed');
  }

  const sanitizedPhone = String(phone).replace(/\D/g, '').slice(-10);
  const newContact = {
    name: String(name).trim(),
    phone: sanitizedPhone,
    relationship: String(relationship || 'Emergency Contact').trim(),
  };

  user.emergencyContacts.push(newContact);
  await user.save();

  const added = user.emergencyContacts[user.emergencyContacts.length - 1];
  res.status(201).json({
    success: true,
    data: {
      id: String(added._id),
      name: added.name,
      phone: added.phone,
      relationship: added.relationship,
    },
  });
};

export const deleteUserEmergencyContact = async (req, res) => {
  const user = await User.findById(req.auth?.sub);
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  const contactId = req.params.contactId;
  user.emergencyContacts = (user.emergencyContacts || []).filter(
    (c) => String(c._id) !== String(contactId)
  );
  await user.save();

  res.json({
    success: true,
    message: 'Emergency contact deleted successfully',
  });
};

export const getUserSavedPaymentMethods = async (req, res) => {
  const user = await User.findById(req.auth?.sub);
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  const methods = Array.isArray(user.savedPaymentMethods) ? user.savedPaymentMethods : [];
  res.json({
    success: true,
    data: {
      results: methods.map((m) => ({
        id: String(m._id),
        type: m.type,
        label: m.label,
        createdAt: m.createdAt,
      })),
    },
  });
};

export const addUserSavedPaymentMethod = async (req, res) => {
  const user = await User.findById(req.auth?.sub);
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  const { type, label } = req.body || {};
  if (!type || !label) {
    throw new ApiError(400, 'type and label are required');
  }

  if (!['upi', 'card'].includes(type)) {
    throw new ApiError(400, 'Invalid payment method type');
  }

  const methods = Array.isArray(user.savedPaymentMethods) ? user.savedPaymentMethods : [];
  if (methods.length >= 10) {
    throw new ApiError(400, 'Maximum 10 saved payment methods allowed');
  }

  const newMethod = {
    type,
    label: String(label).trim(),
  };

  user.savedPaymentMethods.push(newMethod);
  await user.save();

  const added = user.savedPaymentMethods[user.savedPaymentMethods.length - 1];
  res.status(201).json({
    success: true,
    data: {
      id: String(added._id),
      type: added.type,
      label: added.label,
      createdAt: added.createdAt,
    },
  });
};

export const deleteUserSavedPaymentMethod = async (req, res) => {
  const user = await User.findById(req.auth?.sub);
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  const methodId = req.params.methodId;
  user.savedPaymentMethods = (user.savedPaymentMethods || []).filter(
    (m) => String(m._id) !== String(methodId)
  );
  await user.save();

  res.json({
    success: true,
    message: 'Saved payment method deleted successfully',
  });
};

