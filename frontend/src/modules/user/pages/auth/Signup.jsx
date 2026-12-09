import React, { useMemo, useState, useEffect, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import AuthLayout from '../../components/AuthLayout';
import { User, Mail, Camera, Smartphone, ImagePlus, LifeBuoy } from 'lucide-react';
import { clearLocalUserSession, userAuthService } from '../../services/authService';
import { useSettings } from '../../../../shared/context/SettingsContext';

const fieldShellClassName =
  'rounded-2xl border border-slate-200 bg-white px-4 py-4 shadow-sm transition-all flex items-center gap-3 focus-within:border-slate-900 focus-within:ring-4 focus-within:ring-slate-900/5';

const fieldInputClassName =
  'w-full bg-transparent border-none text-[16px] font-semibold text-slate-900 placeholder:text-slate-400 focus:outline-none';

const PENDING_SIGNUP_PHONE_KEY = 'pendingUserSignupPhone';
const PENDING_SIGNUP_REFERRAL_CODE_KEY = 'pendingUserSignupReferralCode';
const PENDING_SIGNUP_PROFILE_IMAGE_KEY = 'pendingUserSignupProfileImage';
const PENDING_SIGNUP_NAME_KEY = 'pendingUserSignupName';
const PENDING_SIGNUP_EMAIL_KEY = 'pendingUserSignupEmail';
const PENDING_SIGNUP_GENDER_KEY = 'pendingUserSignupGender';

const syncPushTokens = () => {
  window.__flushNativeFcmToken?.().catch?.(() => {});
  window.__registerBrowserFcmToken?.({ interactive: true }).catch?.(() => {});
};

const Signup = () => {
  const location = useLocation();
  const { settings } = useSettings();
  const navigate = useNavigate();

  const nameInputRef = useRef(null);
  const emailInputRef = useRef(null);
  const referralInputRef = useRef(null);

  const referralCodeFromQuery = new URLSearchParams(location.search).get('ref') || '';
  const preservedPhone = typeof window !== 'undefined' ? sessionStorage.getItem(PENDING_SIGNUP_PHONE_KEY) || '' : '';
  const preservedReferralCode = typeof window !== 'undefined'
    ? sessionStorage.getItem(PENDING_SIGNUP_REFERRAL_CODE_KEY) || ''
    : '';
  const preservedProfileImage = typeof window !== 'undefined'
    ? sessionStorage.getItem(PENDING_SIGNUP_PROFILE_IMAGE_KEY) || ''
    : '';
  const preservedName = typeof window !== 'undefined'
    ? sessionStorage.getItem(PENDING_SIGNUP_NAME_KEY) || ''
    : '';
  const preservedEmail = typeof window !== 'undefined'
    ? sessionStorage.getItem(PENDING_SIGNUP_EMAIL_KEY) || ''
    : '';
  const preservedGender = typeof window !== 'undefined'
    ? sessionStorage.getItem(PENDING_SIGNUP_GENDER_KEY) || 'prefer-not-to-say'
    : 'prefer-not-to-say';

  const initialPhone = String(location.state?.phone || preservedPhone || '').replace(/\D/g, '').slice(-10);
  
  const [formData, setFormData] = useState({
    phone: initialPhone,
    name: preservedName,
    email: preservedEmail,
    gender: preservedGender,
    profileImage: preservedProfileImage,
    referralCode: String(location.state?.referralCode || referralCodeFromQuery || preservedReferralCode || '').trim().toUpperCase(),
  });

  const [loading, setLoading] = useState(false);
  const [photoUploading, setPhotoUploading] = useState(false);
  const [photoError, setPhotoError] = useState('');
  const [error, setError] = useState('');
  const [otpSending, setOtpSending] = useState(false);

  const appName = settings.general?.app_name || 'App';
  const isValidPhone = /^\d{10}$/.test(formData.phone);
  const hasVerifiedSignupContext = Boolean(location.state?.otpVerified) || Boolean(preservedPhone);
  const [step, setStep] = useState(() => (hasVerifiedSignupContext ? 'profile' : 'phone'));

  useEffect(() => {
    if (step === 'profile' && isValidPhone) {
      sessionStorage.setItem(PENDING_SIGNUP_PHONE_KEY, formData.phone);
    }
  }, [formData.phone, isValidPhone, step]);

  useEffect(() => {
    const normalizedReferralCode = String(formData.referralCode || '').trim().toUpperCase();
    if (normalizedReferralCode) {
      sessionStorage.setItem(PENDING_SIGNUP_REFERRAL_CODE_KEY, normalizedReferralCode);
    } else {
      sessionStorage.removeItem(PENDING_SIGNUP_REFERRAL_CODE_KEY);
    }
  }, [formData.referralCode]);

  useEffect(() => {
    if (formData.profileImage) {
      sessionStorage.setItem(PENDING_SIGNUP_PROFILE_IMAGE_KEY, formData.profileImage);
    }
  }, [formData.profileImage]);

  useEffect(() => {
    if (formData.name) sessionStorage.setItem(PENDING_SIGNUP_NAME_KEY, formData.name);
    if (formData.email) sessionStorage.setItem(PENDING_SIGNUP_EMAIL_KEY, formData.email);
    if (formData.gender) sessionStorage.setItem(PENDING_SIGNUP_GENDER_KEY, formData.gender);
  }, [formData.name, formData.email, formData.gender]);

  useEffect(() => {
    if (location.state?.otpVerified) {
      setStep('profile');
    }
  }, [location.state?.otpVerified]);

  const avatarPreviewUrl = useMemo(() => {
    return formData.profileImage || '';
  }, [formData.profileImage]);

  const readFileAsDataUrl = (file) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read image'));
      reader.readAsDataURL(file);
    });

  const handlePhotoChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setPhotoError('');
    setPhotoUploading(true);

    try {
      const dataUrl = await readFileAsDataUrl(file);
      if (!String(dataUrl || '').startsWith('data:image/')) {
        throw new Error('Please choose an image file');
      }
      const uploadPayload = await userAuthService.uploadProfileImage(dataUrl);
      const secureUrl = uploadPayload?.data?.secureUrl || '';

      if (!secureUrl) {
        throw new Error('Upload failed');
      }

      setFormData((prev) => ({ ...prev, profileImage: secureUrl }));
      sessionStorage.setItem(PENDING_SIGNUP_PROFILE_IMAGE_KEY, secureUrl);
    } catch (err) {
      setPhotoError(err?.message || 'Photo upload failed');
    } finally {
      setPhotoUploading(false);
      e.target.value = '';
    }
  };

  const handleStartSignup = async (e) => {
    e.preventDefault();
    if (!isValidPhone) return;

    setOtpSending(true);
    setError('');

    try {
      clearLocalUserSession();
      await userAuthService.startOtp(formData.phone);

      navigate('/taxi/user/verify-otp', {
        state: {
          phone: formData.phone,
          referralCode: formData.referralCode,
        },
      });
    } catch (err) {
      setError(err?.message || 'Unable to send OTP. Please try again.');
    } finally {
      setOtpSending(false);
    }
  };

  const clearPendingStorage = () => {
    sessionStorage.removeItem(PENDING_SIGNUP_PHONE_KEY);
    sessionStorage.removeItem(PENDING_SIGNUP_REFERRAL_CODE_KEY);
    sessionStorage.removeItem(PENDING_SIGNUP_PROFILE_IMAGE_KEY);
    sessionStorage.removeItem(PENDING_SIGNUP_NAME_KEY);
    sessionStorage.removeItem(PENDING_SIGNUP_EMAIL_KEY);
    sessionStorage.removeItem(PENDING_SIGNUP_GENDER_KEY);
  };

  const handleSignup = async (e, overrides = {}) => {
    e.preventDefault();
    if (!formData.name || !isValidPhone) return;

    setLoading(true);
    setError('');

    try {
      const response = await userAuthService.signup({
        name: formData.name,
        phone: formData.phone,
        email: formData.email,
        gender: formData.gender,
        profileImage: overrides.profileImage ?? formData.profileImage,
        referralCode: formData.referralCode,
      });
      const payload = response?.data || {};

      localStorage.setItem('token', payload.token || '');
      localStorage.setItem('userToken', payload.token || '');
      localStorage.setItem('role', 'user');
      localStorage.setItem('userInfo', JSON.stringify(payload.user || {}));
      syncPushTokens();
      clearPendingStorage();
      navigate('/taxi/user', { replace: true });
    } catch (err) {
      const message = err?.message || 'Signup failed. Please try again.';

      if (message === 'OTP session not found' || message === 'Verify OTP before signup' || message === 'OTP session expired') {
        clearPendingStorage();
        setStep('phone');
        setError('Your verification session expired. Please request a fresh OTP to continue.');
        return;
      }

      setError(message);
    } finally {
      setLoading(false);
    }
  };

  const handleGenderChange = (gender) => {
    setFormData({ ...formData, gender });
  };

  return (
    <AuthLayout
      title={step === 'profile' ? 'Complete your profile' : 'Create your account'}
      subtitle={
        step === 'profile'
          ? `Just a few details to get started with ${appName}`
          : `Start with your mobile number and we will verify it before creating your ${appName} account.`
      }
    >
      {step === 'phone' ? (
        <form onSubmit={handleStartSignup} className="space-y-6">
          <div className="space-y-2">
            <label className="ml-1 text-xs font-bold uppercase tracking-widest text-slate-600">Mobile Number *</label>
            <div className={fieldShellClassName}>
              <Smartphone size={18} className="text-slate-500" />
              <span className="text-[16px] font-bold text-slate-700">+91</span>
              <input
                type="tel"
                maxLength={10}
                placeholder="Enter 10-digit number"
                className={fieldInputClassName}
                value={formData.phone}
                onChange={(e) => setFormData((prev) => ({ ...prev, phone: e.target.value.replace(/\D/g, '') }))}
                required
              />
            </div>
            <p className="ml-1 text-sm text-slate-500">We’ll send a 4-digit OTP to this number.</p>
          </div>

          {error && (
            <p className="text-sm font-bold text-red-500 text-center">{error}</p>
          )}

          <motion.button
            whileTap={{ scale: 0.98 }}
            type="submit"
            disabled={!isValidPhone || otpSending}
            className={`w-full py-4 rounded-xl text-lg font-bold transition-all flex items-center justify-center gap-3 cursor-pointer ${
              isValidPhone && !otpSending
                ? 'bg-black text-white shadow-xl shadow-black/10'
                : 'bg-gray-100 text-gray-400 cursor-not-allowed shadow-none'
            }`}
          >
            {otpSending ? (
              <div className="flex items-center gap-3">
                <span className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin"></span>
                <span>Sending OTP...</span>
              </div>
            ) : (
              <span>Continue</span>
            )}
          </motion.button>

          <div className="space-y-3 text-center">
            <p className="text-sm font-medium text-slate-500">
              Already have an account?{' '}
              <Link
                to="/taxi/user/login"
                state={{ phone: formData.phone }}
                className="font-bold text-black underline underline-offset-4"
              >
                Login
              </Link>
            </p>
            <p className="text-[12px] text-slate-400 font-medium leading-relaxed px-2">
              By continuing, you agree to our
              <Link to="/terms" className="ml-1 text-black underline hover:opacity-70 transition-colors">
                Terms
              </Link>
              {' '}and
              <Link to="/privacy" className="ml-1 text-black underline hover:opacity-70 transition-colors">
                Privacy Policy
              </Link>
            </p>
          </div>
        </form>
      ) : (
      <form onSubmit={handleSignup} className="space-y-6 sm:space-y-8 pb-32">
        {/* Avatar Placeholder - Fully Clickable */}
        <div className="flex flex-col items-center">
            <label className="relative group active:scale-95 transition-all cursor-pointer block">
                <div className="w-24 h-24 rounded-full bg-slate-50 border-2 border-dashed border-slate-300 flex items-center justify-center overflow-hidden shadow-sm group-hover:border-slate-900 transition-colors">
                    {avatarPreviewUrl ? (
                      <img src={avatarPreviewUrl} alt="Profile" className="w-full h-full object-cover" />
                    ) : (
                      <User size={40} className="text-slate-400 group-hover:text-slate-600 transition-colors" />
                    )}
                </div>
                <div className="absolute bottom-1 right-1 w-8 h-8 bg-black rounded-full border-2 border-white flex items-center justify-center text-white shadow-md group-hover:scale-110 transition-transform">
                    <Camera size={14} />
                </div>
                <input
                  type="file"
                  accept="image/*"
                  disabled={photoUploading}
                  className="sr-only"
                  aria-label="Upload profile photo"
                  onChange={handlePhotoChange}
                />
            </label>
            <p className="mt-3 text-[10px] font-bold uppercase tracking-widest text-slate-500">Profile Photo (Optional)</p>
            <p className="mt-1 text-xs font-medium text-slate-500">Tap avatar or choose option below</p>
            <div className="mt-3 grid w-full max-w-[280px] grid-cols-2 gap-2">
              <label className={`relative flex h-11 items-center justify-center gap-2 rounded-2xl border text-[11px] font-bold uppercase tracking-wider transition-all ${
                photoUploading
                  ? 'cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400'
                  : 'cursor-pointer border-slate-200 bg-white text-slate-700 active:scale-[0.99] hover:border-slate-400'
              }`}>
                <ImagePlus size={14} />
                Gallery
                <input
                  type="file"
                  accept="image/*"
                  disabled={photoUploading}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                  aria-label="Upload profile photo from gallery"
                  onChange={handlePhotoChange}
                />
              </label>
              <label className={`relative flex h-11 items-center justify-center gap-2 rounded-2xl border text-[11px] font-bold uppercase tracking-wider transition-all ${
                photoUploading
                  ? 'cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400'
                  : 'cursor-pointer border-slate-900 bg-slate-950 text-white active:scale-[0.99] hover:bg-slate-800'
              }`}>
                <Camera size={14} />
                Camera
                <input
                  type="file"
                  accept="image/*"
                  capture="user"
                  disabled={photoUploading}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                  aria-label="Capture profile photo"
                  onChange={handlePhotoChange}
                />
              </label>
            </div>
            {photoUploading && <p className="text-[11px] font-bold text-slate-500 mt-2">Uploading photo...</p>}
            {photoError && <p className="text-[11px] font-bold text-red-500 mt-2">{photoError}</p>}
        </div>

        <div className="space-y-4 sm:space-y-5">
          <div className="space-y-2">
            <label className="ml-1 text-xs font-bold uppercase tracking-widest text-slate-600">Mobile Number *</label>
            <div className={fieldShellClassName}>
              <Smartphone size={18} className="text-slate-500" />
              <span className="text-[16px] font-bold text-slate-700">+91</span>
              <input
                type="tel"
                maxLength={10}
                placeholder="Enter 10-digit number"
                className={`${fieldInputClassName} text-slate-500`}
                value={formData.phone}
                readOnly
                aria-readonly="true"
                required
              />
            </div>
            <p className="ml-1 text-xs font-medium text-slate-500">Verified number. You can&apos;t edit it here.</p>
          </div>

          <div className="space-y-2">
            <label className="ml-1 text-xs font-bold uppercase tracking-widest text-slate-600">Full Name *</label>
            <div className={fieldShellClassName}>
              <User size={18} className="text-slate-500" />
              <input 
                ref={nameInputRef}
                type="text" 
                placeholder="Enter your name"
                className={fieldInputClassName}
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                onFocus={(e) => e.target.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    emailInputRef.current?.focus();
                  }
                }}
                required
                autoFocus
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className="ml-1 text-xs font-bold uppercase tracking-widest text-slate-600">Email Address (Optional)</label>
            <div className={fieldShellClassName}>
              <Mail size={18} className="text-slate-500" />
              <input 
                ref={emailInputRef}
                type="email" 
                placeholder="Enter email address"
                className={fieldInputClassName}
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                onFocus={(e) => e.target.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    referralInputRef.current?.focus();
                  }
                }}
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className="ml-1 text-xs font-bold uppercase tracking-widest text-slate-600">Referral Code (Optional)</label>
            <div className={fieldShellClassName}>
              <User size={18} className="text-slate-500" />
              <input
                ref={referralInputRef}
                type="text"
                placeholder="Enter referral code"
                className={fieldInputClassName}
                value={formData.referralCode}
                onFocus={(e) => e.target.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                onChange={(e) => setFormData((current) => ({
                  ...current,
                  referralCode: e.target.value.trim().toUpperCase(),
                }))}
              />
            </div>
            <p className="ml-1 text-xs font-medium text-slate-500">If someone shared a referral link, the code should already be filled in.</p>
          </div>

          <div className="space-y-3">
             <label className="ml-1 text-xs font-bold uppercase tracking-widest text-slate-600">Gender</label>
             <div className="grid grid-cols-3 gap-2 sm:flex sm:flex-wrap">
                {['Male', 'Female', 'Other'].map((g) => (
                    <button
                        key={g}
                        type="button"
                        onClick={() => handleGenderChange(g.toLowerCase())}
                        className={`w-full py-3 rounded-xl text-[13px] font-bold border-2 transition-all cursor-pointer ${
                            formData.gender === g.toLowerCase() 
                            ? 'border-black bg-black text-white shadow-sm' 
                            : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50'
                        }`}
                    >
                        {g}
                    </button>
                ))}
             </div>
          </div>

          {error && (
            <p className="text-sm font-bold text-red-500 text-center">{error}</p>
          )}
        </div>

        <div className="space-y-3 pt-2">
          <motion.button 
            whileTap={{ scale: 0.98 }}
            type="submit"
            disabled={!formData.name || !isValidPhone || loading || photoUploading}
            className={`w-full py-4 rounded-xl text-lg font-bold shadow-xl transition-all flex items-center justify-center gap-3 cursor-pointer ${
              formData.name && isValidPhone && !loading && !photoUploading
              ? 'bg-black text-white shadow-black/10' 
              : 'bg-gray-100 text-gray-400 cursor-not-allowed shadow-none'
            }`}
          >
            {loading ? (
              <span className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin"></span>
            ) : (
              <span>Let's Go!</span>
            )}
          </motion.button>

          <button
            type="button"
            onClick={() => navigate('/support')}
            className="w-full py-3 text-sm font-bold text-slate-500 transition-colors hover:text-slate-900 flex items-center justify-center gap-2 cursor-pointer"
          >
            <LifeBuoy size={16} />
            Need Help?
          </button>
        </div>

        <div className="space-y-3 text-center">
          <p className="text-sm font-medium text-slate-500">
            Already have an account?{' '}
            <Link
              to="/taxi/user/login"
              state={{ phone: formData.phone }}
              className="font-bold text-black underline underline-offset-4"
            >
              Login
            </Link>
          </p>
          <p className="text-[12px] text-slate-400 font-medium leading-relaxed px-1 sm:px-2">
            By creating an account, you agree to our
            <Link to="/terms" className="ml-1 text-black underline hover:opacity-70 transition-colors">
              Terms
            </Link>
            {' '}and
            <Link to="/privacy" className="ml-1 text-black underline hover:opacity-70 transition-colors">
              Privacy Policy
            </Link>
          </p>
        </div>
      </form>
      )}
    </AuthLayout>
  );
};

export default Signup;
