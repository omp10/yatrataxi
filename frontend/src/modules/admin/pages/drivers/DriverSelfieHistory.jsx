import React, { useEffect, useState } from 'react';
import { adminService } from '../../services/adminService';

const formatDateTime = (value) => {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const DriverSelfieHistory = ({ driverId }) => {
  const [items, setItems] = useState([]);
  const [page, setPage] = useState(1);
  const [lastPage, setLastPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;

    const load = async () => {
      setLoading(true);
      setError('');
      try {
        const response = await adminService.getDriverSelfieHistory(driverId, { page, limit: 20 });
        if (!active) return;
        const payload = response?.data || {};
        setItems(Array.isArray(payload.results) ? payload.results : []);
        setLastPage(Number(payload.paginator?.last_page || 1));
        setTotal(Number(payload.paginator?.total || 0));
      } catch (err) {
        if (!active) return;
        setError(err?.message || 'Unable to load selfie history');
      } finally {
        if (active) setLoading(false);
      }
    };

    load();
    return () => {
      active = false;
    };
  }, [driverId, page]);

  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-gray-200 p-8 text-center text-sm text-gray-500">
        Loading selfie history...
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-white rounded-xl border border-rose-100 p-8 text-center text-sm text-rose-600">{error}</div>
    );
  }

  if (!items.length) {
    return (
      <div className="bg-white rounded-xl border border-gray-200 p-8 text-center text-sm text-gray-500">
        No selfie verifications recorded yet.
      </div>
    );
  }

  return (
    <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
      <div className="px-6 py-4 border-b border-gray-100 text-sm text-gray-500">
        {total} selfie verification{total === 1 ? '' : 's'} · each is valid for 24 hours
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left">
          <thead className="bg-gray-50 text-xs uppercase text-gray-500">
            <tr>
              <th className="px-6 py-3">Selfie</th>
              <th className="px-6 py-3">Date &amp; Time</th>
              <th className="px-6 py-3">Valid Until</th>
              <th className="px-6 py-3">GPS Location</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 text-sm text-gray-700">
            {items.map((item) => {
              const [lng, lat] = Array.isArray(item.coordinates) ? item.coordinates : [];
              const hasLocation = Number.isFinite(lat) && Number.isFinite(lng);
              return (
                <tr key={item._id}>
                  <td className="px-6 py-3">
                    <a href={item.imageUrl} target="_blank" rel="noreferrer">
                      <img
                        src={item.imageUrl}
                        alt="Driver selfie"
                        className="h-14 w-14 rounded-lg object-cover border border-gray-200"
                      />
                    </a>
                  </td>
                  <td className="px-6 py-3 whitespace-nowrap">{formatDateTime(item.capturedAt)}</td>
                  <td className="px-6 py-3 whitespace-nowrap">{formatDateTime(item.validUntil)}</td>
                  <td className="px-6 py-3">
                    {hasLocation ? (
                      <a
                        href={`https://www.google.com/maps?q=${lat},${lng}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-indigo-600 hover:underline"
                      >
                        {lat.toFixed(5)}, {lng.toFixed(5)}
                      </a>
                    ) : (
                      <span className="text-gray-400">Not recorded</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {lastPage > 1 && (
        <div className="flex items-center justify-end gap-2 px-6 py-3 border-t border-gray-100 text-sm">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((current) => Math.max(1, current - 1))}
            className="rounded-lg border border-gray-200 px-3 py-1.5 disabled:opacity-50"
          >
            Previous
          </button>
          <span className="text-gray-500">
            Page {page} of {lastPage}
          </span>
          <button
            type="button"
            disabled={page >= lastPage}
            onClick={() => setPage((current) => Math.min(lastPage, current + 1))}
            className="rounded-lg border border-gray-200 px-3 py-1.5 disabled:opacity-50"
          >
            Next
          </button>
        </div>
      )}
    </div>
  );
};

export default DriverSelfieHistory;
