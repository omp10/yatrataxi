import api from '../../../shared/api/axiosInstance';
import { getLocalDriverToken } from './registrationService';

const withDriverAuth = (config = {}) => {
  const token = getLocalDriverToken();

  if (!token) {
    return config;
  }

  return {
    ...config,
    headers: {
      ...(config.headers || {}),
      Authorization: `Bearer ${token}`,
    },
  };
};

export const POOLING_TRIP_SOCKET_EVENT = 'poolingTripUpdated';

export const getDriverPoolingTrips = (scope = 'upcoming') =>
  api.get('/drivers/pooling/trips', withDriverAuth({ params: { scope } }));
