import { useEffect } from 'react';
import toast from 'react-hot-toast';
import { socketService } from '../../../shared/api/socket';
import { POOLING_TRIP_SOCKET_EVENT } from '../services/poolingDriverService';

// Shows pooling booking changes (new passenger, cancellation, car assignment) anywhere in the driver app.
const DriverPoolingUpdateToast = () => {
    useEffect(() => {
        const onUpdate = (payload = {}) => {
            const title = payload.title || 'Pooling trip updated';
            toast(payload.body ? `${title}\n${payload.body}` : title, { icon: '🚗', duration: 6000 });
        };
        socketService.on(POOLING_TRIP_SOCKET_EVENT, onUpdate);
        return () => socketService.off(POOLING_TRIP_SOCKET_EVENT, onUpdate);
    }, []);

    return null;
};

export default DriverPoolingUpdateToast;
