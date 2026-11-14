import { useEffect, useRef } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { safeReturnTo } from '../routes/navigation';
import { RouteLoading } from '../routes/RouteBoundary';

export default function OAuthCallbackPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { login } = useAuth();
  const handled = useRef(false);
  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    const token = params.get('token');
    const error = params.get('error');
    let destination = '/dashboard';
    try { destination = safeReturnTo(sessionStorage.getItem('pburls:auth-return')); sessionStorage.removeItem('pburls:auth-return'); } catch { /* Optional return destination. */ }
    const challenge = new URLSearchParams(location.hash.slice(1));
    if (challenge.get('userId') && challenge.get('loginChallenge')) {
      login(null); // Start an account boundary before completing the new sign-in.
      navigate('/auth?' + new URLSearchParams({ next: destination }), { replace: true, state: { mfa: { userId: challenge.get('userId'), loginChallenge: challenge.get('loginChallenge') } } });
      return;
    }
    if (error || !token) { navigate('/auth?' + new URLSearchParams({ error: error || 'Sign-in could not be completed. Please try again.' }), { replace: true }); return; }
    login(token);
    // Protected routes load the actual profile and enforce its current role.
    // Replace removes the callback (and token) from browser history.
    navigate(destination, { replace: true });
  }, [params, login, navigate, location.hash]);
  return <RouteLoading />;
}
