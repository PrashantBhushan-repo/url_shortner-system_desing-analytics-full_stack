import { Component, lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { useAuth } from '../../context/AuthContext';
import { assistantCapabilities } from '../../services/assistantClient.js';
import { assistantIdentityKey } from '../../services/assistantSession.js';
import { getAuthSessionEpoch, subscribeAuthSession } from '../../services/urlApi.js';
import './assistant.css';

const LegacyAssistant = lazy(() => import('./LegacyAiAssistantWidget'));
const AssistantV2 = lazy(() => import('./AssistantV2'));

class AssistantBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <div className="assistant-discovery" role="alert">The assistant could not be displayed. Reload this page to start a new conversation. Check your links before repeating a change.</div> : this.props.children;
  }
}

function AssistantSelector({ legacyAllowed, identityKey }) {
  const [configuration, setConfiguration] = useState(null);
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    assistantCapabilities(controller.signal).then(value => {
      if (!controller.signal.aborted) { setConfiguration(value); setFailed(false); }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt]);
  if (failed) return <div className="assistant-discovery" role="status">Assistant temporarily unavailable.<button onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>Retry connection</button></div>;
  if (!configuration) return null;
  // A v2 request failure never falls back to legacy execution.
  return <Suspense fallback={null}>{configuration.enabled ? <AssistantV2 key={identityKey} capabilities={configuration} /> : legacyAllowed ? <LegacyAssistant key={identityKey} /> : null}</Suspense>;
}

export default function SafeAiAssistantWidget({ legacyAllowed = true }) {
  const { user, token, loading } = useAuth();
  const epoch = useSyncExternalStore(subscribeAuthSession, getAuthSessionEpoch);
  const identityKey = assistantIdentityKey(user, token, epoch);
  if (loading) return null;
  return <AssistantBoundary key={identityKey}><AssistantSelector legacyAllowed={legacyAllowed} identityKey={identityKey} /></AssistantBoundary>;
}
